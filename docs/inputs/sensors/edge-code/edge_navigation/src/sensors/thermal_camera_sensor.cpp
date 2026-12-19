/**
 * @file thermal_camera_sensor.cpp
 * @brief ThermalCameraSensor implementation (Optris libirimager direct binding)
 *
 * Ports the standalone thermal-temp/snap_headless.cpp capture into the ISensor
 * lifecycle: the SDK stream is initialized + warmed up once in initialize(), and
 * each trigger() grabs a frame and writes a radiometric float32 degC TIFF using
 * the MeasureCommand-supplied output_dir/file_prefix.
 */

#include "sensors/thermal_camera_sensor.hpp"
#include "navigation/config.hpp"
#include "navigation/logger.hpp"

#include <algorithm>
#include <chrono>
#include <thread>
#include <vector>

#ifdef HAVE_LIBIRIMAGER

#include <opencv2/opencv.hpp>
#include "libirimager/direct_binding.h"

namespace sensors {

using namespace navigation;

namespace {
// Optris thermal encoding: degC = raw / 10 - 100 (standard 1-decimal range).
inline double rawToCelsius(double raw) { return raw / 10.0 - 100.0; }

// Frames to grab after forcing a shutter flag/NUC, letting the shutter physically
// close and reopen before we trust the stream (matches snap_headless.cpp).
constexpr int kSettleFrames = 80;

// Per-trigger frames to pull before capturing, to flush the SDK's internal buffer
// queue (buffer_queue_size in the XML, default 5) so an on-demand capture from
// the already-open stream returns a current frame, not a stale queued one.
constexpr int kTriggerFlushFrames = 8;

// Retry budget for grabbing one confirmed-good frame. The direct binding returns
// a transient non-zero code between frame deliveries; at ~30 Hz this spans ~2s,
// ample for the warm, already-open stream to deliver a valid frame.
constexpr int kGrabAttempts = 60;

// Max time captureFrame() spends re-grabbing while the shutter flag is moving
// (meta.flagState != 0). A NUC cycle is well under a second; this budget covers
// several attempts. On expiry the frame is written anyway with its non-zero
// flag_state recorded, since a suspect frame beats a missing one.
constexpr auto kFlagWaitTimeout = std::chrono::seconds(6);

// Max time trigger() blocks waiting for an in-progress range switch to settle.
// A switch is terminate()+re-init+warm-up (~20-25s); this gives generous margin
// so a switch kicked off at PREPARE that overran navigation still completes.
constexpr auto kReconfigWaitTimeout = std::chrono::seconds(60);

// Reverse-lookup the boot range enum: the key in the config thermal_ranges table
// whose XML equals thermal_config_xml (the boot default). Returns "" if the boot
// XML is not present in the table. Used so getCurrentRange() reports "150-900"
// (not "") at boot, letting a same-range mission skip a needless re-init, and so
// a fall-back-to-boot switch records the range it actually landed on.
std::string bootRangeEnum() {
    const std::string boot_xml = Config::instance().getThermalConfigXmlPath();
    const auto cfg = Config::instance().getConfig();
    auto it = cfg.find("thermal_ranges");
    if (it != cfg.end() && it->is_object()) {
        for (const auto& [key, val] : it->items()) {
            if (val.is_string() && val.get<std::string>() == boot_xml) {
                return key;
            }
        }
    }
    return "";
}
}  // namespace

ThermalCameraSensor::ThermalCameraSensor(const std::string& name)
    : name_(name) {}

ThermalCameraSensor::~ThermalCameraSensor() {
    joinReconfigWorker();
    if (initialized_) {
        shutdown();
    }
}

void ThermalCameraSensor::joinReconfigWorker() {
    // Must be called without holding reconfig_mutex_ (the worker needs it to finish).
    if (reconfig_worker_.joinable()) {
        reconfig_worker_.join();
    }
}

Result<void, SensorError> ThermalCameraSensor::openStream(const std::string& xml,
                                                          int warmup_frames) {
    const int warmup = std::max(warmup_frames, 1);
    current_xml_ = xml;  // remember for self-heal reopen (must not revert to config default)

    // Bring up the USB stream. Loads per-serial calibration from the config XML's
    // calipath. Non-zero => bad config path, missing calibration, or permissions.
    if (::evo_irimager_usb_init(xml.c_str(), 0, 0) != 0) {
        return Result<void, SensorError>::Err(SensorError::NOT_INITIALIZED,
            "evo_irimager_usb_init failed (check config path '" + xml +
            "', calibration files, and USB permissions)");
    }

    ::evo_irimager_get_serial(&serial_);
    Logger::info("[ThermalCameraSensor:{}] Camera serial: {}", name_, serial_);

    if (::evo_irimager_get_thermal_image_size(&thermal_w_, &thermal_h_) != 0 ||
        ::evo_irimager_get_palette_image_size(&palette_w_, &palette_h_) != 0) {
        ::evo_irimager_terminate();
        return Result<void, SensorError>::Err(SensorError::NOT_INITIALIZED,
            "could not query thermal/palette image sizes");
    }
    Logger::info("[ThermalCameraSensor:{}] thermal={}x{} palette={}x{}",
                 name_, thermal_w_, thermal_h_, palette_w_, palette_h_);

    // Record radiation parameters so each capture's sidecar reports the true
    // values in effect. Tune emissivity per target (e.g. ~0.9 oxidized steel).
    ::evo_irimager_set_radiation_parameters(emissivity_, transmissivity_, ambient_c_);

    // Force one NUC (shutter flag), let the shutter close/reopen, then warm the
    // stream so cold-start corner non-uniformity converges. Mirrors the proven
    // snap_headless.cpp sequence: settle after the flag, then a warm-up loop that
    // TOLERATES the transient per-frame errors the direct binding returns between
    // deliveries but requires at least one good frame - otherwise a dead/busy
    // stream would silently pass and only surface as a failed capture later.
    std::vector<unsigned short> thermal(static_cast<size_t>(thermal_w_) * thermal_h_);
    std::vector<unsigned char>  palette(static_cast<size_t>(palette_w_) * palette_h_ * 3);
    EvoIRFrameMetadata meta;

    auto grab = [&]() {
        return ::evo_irimager_get_thermal_palette_image_metadata(
            thermal_w_, thermal_h_, thermal.data(),
            palette_w_, palette_h_, palette.data(), &meta);
    };

    ::evo_irimager_trigger_shutter_flag();
    for (int i = 0; i < kSettleFrames; ++i) grab();

    bool got = false;
    int last_err = 0;
    for (int i = 0; i < warmup; ++i) {
        int err = grab();
        if (err != 0) { last_err = err; continue; }
        got = true;
    }
    if (!got) {
        ::evo_irimager_terminate();
        return Result<void, SensorError>::Err(SensorError::NOT_INITIALIZED,
            "no valid thermal frame during warm-up (last error " +
            std::to_string(last_err) + ")");
    }

    Logger::info("[ThermalCameraSensor:{}] Stream open, warmed up {} frames", name_, warmup);
    return Result<void, SensorError>::Ok();
}

Result<void, SensorError> ThermalCameraSensor::initialize() {
    // Preheat once: open the USB stream and warm it up here so on-demand captures
    // in trigger() are fast (just flush the queue + grab a fresh frame), rather
    // than paying the ~500-frame warm-up on every waypoint. The stream is held
    // open for the sensor's lifetime and released in shutdown(). If a grab ever
    // fails mid-mission, trigger() self-heals by reopening once (see below).
    Logger::info("[ThermalCameraSensor:{}] Initializing (preheating stream)...", name_);
    // Seed the radiation parameters from config BEFORE the first openStream(), so
    // the preheat (and any PREPARE-phase range switch) runs at the configured
    // emissivity rather than the header's placeholder 1.0. Each capture then
    // overrides these per measurement.
    setRadiationParameters(Config::instance().getThermalEmissivity(),
                           Config::instance().getThermalTransmissivity(),
                           Config::instance().getThermalReflectedTempC());
    auto result = openStream(Config::instance().getThermalConfigXmlPath(),
                             Config::instance().getThermalWarmupFrames());
    if (result.isError()) {
        return result;
    }
    // Record the boot range enum so getCurrentRange() reports it (not "") and a
    // same-range mission can skip a needless re-init.
    current_range_ = bootRangeEnum();
    initialized_ = true;
    return Result<void, SensorError>::Ok();
}

bool ThermalCameraSensor::isReady() const {
    return initialized_;
}

std::string ThermalCameraSensor::getCurrentRange() const {
    std::lock_guard<std::mutex> lock(reconfig_mutex_);
    return current_range_;
}

Result<void, SensorError> ThermalCameraSensor::reconfigureAsync(
    const std::string& range, const std::string& xml, int warmup_frames) {
    if (!initialized_) {
        return Result<void, SensorError>::Err(SensorError::NOT_INITIALIZED,
            "cannot switch thermal range before initialize()");
    }

    // Reap a previously-finished worker before starting a new one.
    joinReconfigWorker();

    {
        std::lock_guard<std::mutex> lock(reconfig_mutex_);
        if (reconfig_state_ == ReconfigState::WARMING) {
            return Result<void, SensorError>::Err(SensorError::NOT_SUPPORTED,
                "a thermal range switch is already in progress");
        }
        reconfig_state_ = ReconfigState::WARMING;
        reconfig_error_.clear();
    }

    Logger::info("[ThermalCameraSensor:{}] Switching thermal range -> {} (xml '{}', {} warm-up frames)",
                 name_, range, xml, warmup_frames);

    // Worker: terminate the current stream and re-init on the target XML. Runs
    // openStream() OUTSIDE the lock (it takes ~20s) so trigger() can acquire the
    // lock and wait on the condvar. On failure, fall back to the boot range so the
    // camera stays usable; the range mismatch is exposed via getCurrentRange() and
    // recorded in the sidecar as a miscalibration guard.
    reconfig_worker_ = std::thread([this, range, xml, warmup_frames]() {
        ::evo_irimager_terminate();
        auto result = openStream(xml, warmup_frames);

        std::lock_guard<std::mutex> lock(reconfig_mutex_);
        if (result.isOk()) {
            current_range_ = range;
            reconfig_state_ = ReconfigState::READY;
            Logger::info("[ThermalCameraSensor:{}] Thermal range switch to {} complete", name_, range);
        } else {
            reconfig_error_ = std::string(result.errorMessage());
            Logger::warn("[ThermalCameraSensor:{}] Range switch to {} failed ({}); "
                         "falling back to boot range", name_, range, reconfig_error_);
            auto fallback = openStream(Config::instance().getThermalConfigXmlPath(),
                                       Config::instance().getThermalWarmupFrames());
            current_range_ = bootRangeEnum();
            if (fallback.isError()) {
                // Total loss: even the boot range would not come up. Report
                // not-ready so the next trigger() fails cleanly.
                initialized_ = false;
                Logger::error("[ThermalCameraSensor:{}] Fallback to boot range also failed: {}",
                              name_, std::string(fallback.errorMessage()));
            }
            reconfig_state_ = ReconfigState::FAILED;
        }
        reconfig_cv_.notify_all();
    });

    return Result<void, SensorError>::Ok();
}

void ThermalCameraSensor::setOutputConfig(const SensorOutputConfig& config) {
    output_config_ = config;
}

Result<void, SensorError> ThermalCameraSensor::beginCapture() {
    if (!isReady()) {
        return Result<void, SensorError>::Err(SensorError::NOT_INITIALIZED,
            "Thermal camera not initialized");
    }

    // Block until any in-progress range switch (kicked off at PREPARE) settles, so
    // we never grab from a stream that is mid-re-init. WARMING -> READY|FAILED; on
    // FAILED the stream has fallen back to the boot range and we proceed anyway
    // (the sidecar records the actual range). A timeout means the switch is wedged.
    {
        std::unique_lock<std::mutex> lock(reconfig_mutex_);
        if (reconfig_state_ == ReconfigState::WARMING) {
            Logger::info("[ThermalCameraSensor:{}] Waiting for thermal range switch to finish...", name_);
            bool settled = reconfig_cv_.wait_for(lock, kReconfigWaitTimeout,
                [this]() { return reconfig_state_ != ReconfigState::WARMING; });
            if (!settled) {
                return Result<void, SensorError>::Err(SensorError::CAPTURE_FAILED,
                    "timed out waiting for thermal range switch to complete");
            }
        }
    }

    // If the switch (or its fallback) tore the stream down entirely, bail cleanly.
    if (!initialized_) {
        return Result<void, SensorError>::Err(SensorError::NOT_INITIALIZED,
            "thermal stream is down after a failed range switch");
    }

    // Push this capture's radiation parameters to the camera. Must happen HERE,
    // not in setRadiationParameters(): only past the reconfigure fence above is
    // the SDK guaranteed not to be mid-terminate()/usb_init() on the worker
    // thread. It must also precede the first captureFrame()'s flush, since the
    // up-to-5 frames already in the SDK's buffer queue were converted with the
    // previous capture's parameters and only that flush discards them. Once per
    // burst is deliberate: every frame in a burst must share one radiometric
    // config or the frames are not comparable as a set. On failure we warn and
    // continue (as openStream() does) - the camera then keeps its previous
    // values while the sidecar reports the requested ones.
    if (::evo_irimager_set_radiation_parameters(emissivity_, transmissivity_, ambient_c_) != 0) {
        Logger::warn("[ThermalCameraSensor:{}] set_radiation_parameters failed "
                     "(e={:.3f} t={:.3f} ambient={:.1f}); camera kept its previous values",
                     name_, static_cast<float>(emissivity_), static_cast<float>(transmissivity_),
                     static_cast<float>(ambient_c_));
    }

    // Settle pause before the shot: let the robot/gimbal come fully to rest so the
    // frame isn't smeared by residual motion at the waypoint. For a burst this is
    // paid once - the inter-frame dwell already covers settling between frames.
    std::this_thread::sleep_for(std::chrono::seconds(1));

    return Result<void, SensorError>::Ok();
}

Result<void, SensorError> ThermalCameraSensor::captureFrame() {
    if (!isReady()) {
        return Result<void, SensorError>::Err(SensorError::NOT_INITIALIZED,
            "Thermal camera not initialized");
    }

    if (output_config_.file_prefix.empty()) {
        return Result<void, SensorError>::Err(SensorError::CAPTURE_FAILED,
            "No file prefix set - call setOutputConfig() before captureFrame()");
    }

    // On-demand capture from the already-open, already-warm stream (preheated in
    // initialize()). No re-warm here - the autoflag keeps NUC current and the
    // camera stays warm, so we just flush the buffer queue and grab a fresh frame.
    std::vector<unsigned short> thermal(static_cast<size_t>(thermal_w_) * thermal_h_);
    std::vector<unsigned char>  palette(static_cast<size_t>(palette_w_) * palette_h_ * 3);
    EvoIRFrameMetadata meta;

    auto grab = [&]() {
        return ::evo_irimager_get_thermal_palette_image_metadata(
            thermal_w_, thermal_h_, thermal.data(),
            palette_w_, palette_h_, palette.data(), &meta);
    };

    auto grabConfirmed = [&]() -> int {
        int err = -1;
        for (int i = 0; i < kTriggerFlushFrames; ++i) grab();   // flush stale queued frames
        for (int i = 0; i < kGrabAttempts; ++i) {               // retry through transient errors
            err = grab();
            if (err == 0) return 0;
        }
        return err;
    };

    int err = grabConfirmed();
    if (err != 0) {
        // The held-open stream may have stalled/died mid-mission (USB glitch,
        // idle for a long time). Self-heal once: reopen + re-warm, then retry.
        Logger::warn("[ThermalCameraSensor:{}] grab failed (last error {}), reopening stream",
                     name_, err);
        ::evo_irimager_terminate();
        // Reopen the CURRENT range's XML (not the config default) so a mid-mission
        // stall after a range switch does not silently revert the calibration.
        auto reopen = openStream(current_xml_, Config::instance().getThermalWarmupFrames());
        if (reopen.isError()) {
            initialized_ = false;   // stream is down; report not-ready until re-init
            return Result<void, SensorError>::Err(SensorError::CAPTURE_FAILED,
                "thermal stream reopen failed: " + std::string(reopen.errorMessage()));
        }
        err = grabConfirmed();
        if (err != 0) {
            return Result<void, SensorError>::Err(SensorError::CAPTURE_FAILED,
                "no valid thermal frame after stream reopen (last error " +
                std::to_string(err) + ")");
        }
    }

    // The frame we just grabbed may have been taken while the shutter flag was
    // moving (flagState != 0), which makes it radiometrically suspect. The
    // autoflag cycle is short, so re-grab until the shutter is open again, within
    // a bounded budget. If it never clears we write the frame ANYWAY: flag_state
    // lands in the sidecar and ingest already treats non-zero as suspect, so a
    // suspect frame beats a hole in the coverage.
    if (meta.flagState != 0) {
        Logger::info("[ThermalCameraSensor:{}] Shutter flag active (state {}), waiting for it to clear",
                     name_, meta.flagState);
        auto flag_deadline = std::chrono::steady_clock::now() + kFlagWaitTimeout;
        bool grab_died = false;
        while (meta.flagState != 0 && std::chrono::steady_clock::now() < flag_deadline) {
            std::this_thread::sleep_for(std::chrono::milliseconds(200));
            if (grabConfirmed() != 0) {
                // Stream went bad mid-wait. Stop re-grabbing and keep the frame we
                // already have rather than trading a suspect frame for no frame.
                grab_died = true;
                break;
            }
        }
        if (grab_died) {
            Logger::warn("[ThermalCameraSensor:{}] Grab failed while waiting for the shutter flag; "
                         "writing the last good frame (flag_state {})", name_, meta.flagState);
        } else if (meta.flagState != 0) {
            Logger::warn("[ThermalCameraSensor:{}] Shutter flag still active (state {}) after {}s; "
                         "writing the frame anyway (flag_state is recorded in the sidecar)",
                         name_, meta.flagState,
                         std::chrono::duration_cast<std::chrono::seconds>(kFlagWaitTimeout).count());
        } else {
            Logger::info("[ThermalCameraSensor:{}] Shutter flag cleared", name_);
        }
    }

    // Wrap the raw thermal buffer as a 16-bit Mat (no copy). degC = raw/10 - 100.
    cv::Mat t16(thermal_h_, thermal_w_, CV_16UC1, thermal.data());

    double rawMin, rawMax;
    cv::Point minLoc, maxLoc;
    cv::minMaxLoc(t16, &rawMin, &rawMax, &minLoc, &maxLoc);

    ThermalCaptureStats stats;
    stats.valid          = true;
    stats.serial         = serial_;
    stats.width          = thermal_w_;
    stats.height         = thermal_h_;
    stats.emissivity     = emissivity_;
    stats.transmissivity = transmissivity_;
    stats.ambient_c      = ambient_c_;
    stats.frame_counter  = meta.counter;
    stats.chip_c         = meta.tempChip;
    stats.flag_c         = meta.tempFlag;
    stats.box_c          = meta.tempBox;
    stats.flag_state     = meta.flagState;
    stats.min_c          = rawToCelsius(rawMin);
    stats.mean_c         = rawToCelsius(cv::mean(t16)[0]);
    stats.max_c          = rawToCelsius(rawMax);
    stats.center_c       = rawToCelsius(t16.at<unsigned short>(thermal_h_ / 2, thermal_w_ / 2));
    stats.hotspot_c      = stats.max_c;
    stats.hotspot_x      = maxLoc.x;
    stats.hotspot_y      = maxLoc.y;

    const std::string base       = output_config_.output_dir + "/" + output_config_.file_prefix;
    const std::string tiff_path  = base + ".tiff";

    // Radiometric source of truth: 32-bit float TIFF, every pixel IS the
    // temperature in degC (raw*0.1 - 100). Reload with IMREAD_UNCHANGED.
    cv::Mat celsius;
    t16.convertTo(celsius, CV_32F, 0.1, -100.0);
    if (!cv::imwrite(tiff_path, celsius)) {
        return Result<void, SensorError>::Err(SensorError::CAPTURE_FAILED,
            "failed to write thermal TIFF: " + tiff_path);
    }

    last_stats_ = stats;
    Logger::info("[ThermalCameraSensor:{}] Captured {} (min={:.1f} mean={:.1f} max={:.1f} degC, "
                 "hotspot at {},{})",
                 name_, tiff_path, stats.min_c, stats.mean_c, stats.max_c,
                 stats.hotspot_x, stats.hotspot_y);
    return Result<void, SensorError>::Ok();
}

Result<void, SensorError> ThermalCameraSensor::trigger() {
    // The single-frame path is literally the burst path with N==1: the same two
    // calls in the same order MeasureCommand makes. Keep it that way so a change
    // to either half cannot make the two diverge.
    auto begin = beginCapture();
    if (begin.isError()) {
        return begin;
    }
    return captureFrame();
}

void ThermalCameraSensor::shutdown() {
    // Join any in-flight range switch before terminating so the worker never
    // touches the SDK after we tear the stream down.
    joinReconfigWorker();
    if (!initialized_) {
        return;
    }
    // Release the persistent stream opened in initialize().
    Logger::info("[ThermalCameraSensor:{}] Shutting down", name_);
    ::evo_irimager_terminate();
    initialized_ = false;
}

} // namespace sensors

#else  // HAVE_LIBIRIMAGER not defined

// ----------------------------------------------------------------------------
// Stub build (no Optris SDK on this host). Lets the system compile off-robot;
// the sensor reports not-supported so a mission using it fails cleanly rather
// than silently producing nothing. Real capture requires deploying on the robot
// with libirimager installed (see CMakeLists HAVE_LIBIRIMAGER detection).
// ----------------------------------------------------------------------------

namespace sensors {

using namespace navigation;

ThermalCameraSensor::ThermalCameraSensor(const std::string& name)
    : name_(name) {}

ThermalCameraSensor::~ThermalCameraSensor() = default;

void ThermalCameraSensor::joinReconfigWorker() {
    if (reconfig_worker_.joinable()) {
        reconfig_worker_.join();
    }
}

std::string ThermalCameraSensor::getCurrentRange() const {
    std::lock_guard<std::mutex> lock(reconfig_mutex_);
    return current_range_;
}

Result<void, SensorError> ThermalCameraSensor::reconfigureAsync(
    const std::string& range, const std::string& xml, int warmup_frames) {
    (void)range; (void)xml; (void)warmup_frames;
    return Result<void, SensorError>::Err(SensorError::NOT_SUPPORTED,
        "thermal_camera built without libirimager (range switching unavailable)");
}

Result<void, SensorError> ThermalCameraSensor::initialize() {
    Logger::warn("[ThermalCameraSensor:{}] Built without libirimager (Optris SDK); "
                 "thermal capture unavailable on this host", name_);
    return Result<void, SensorError>::Err(SensorError::NOT_SUPPORTED,
        "thermal_camera built without libirimager (deploy on the robot)");
}

bool ThermalCameraSensor::isReady() const {
    return false;
}

void ThermalCameraSensor::setOutputConfig(const SensorOutputConfig& config) {
    output_config_ = config;
}

Result<void, SensorError> ThermalCameraSensor::beginCapture() {
    return Result<void, SensorError>::Err(SensorError::NOT_SUPPORTED,
        "thermal_camera built without libirimager (deploy on the robot)");
}

Result<void, SensorError> ThermalCameraSensor::captureFrame() {
    return Result<void, SensorError>::Err(SensorError::NOT_SUPPORTED,
        "thermal_camera built without libirimager (deploy on the robot)");
}

Result<void, SensorError> ThermalCameraSensor::trigger() {
    return Result<void, SensorError>::Err(SensorError::NOT_SUPPORTED,
        "thermal_camera built without libirimager (deploy on the robot)");
}

void ThermalCameraSensor::shutdown() {
    initialized_ = false;
}

} // namespace sensors

#endif // HAVE_LIBIRIMAGER

// ----------------------------------------------------------------------------
// Shared by both builds: touches no SDK symbols, so one definition serves the
// real and the stub branch (MeasureCommand calls it in either).
// ----------------------------------------------------------------------------

namespace sensors {

void ThermalCameraSensor::setRadiationParameters(float emissivity, float transmissivity,
                                                 float reflected_c) {
    // Warn and clamp rather than reject: a bad value in a mission file must not
    // abort the run. The sidecar then reports the clamped value actually applied.
    auto clampUnit = [this](const char* what, float v) {
        const float c = std::min(std::max(v, 0.01f), 1.0f);
        if (c != v) {
            navigation::Logger::warn(
                "[ThermalCameraSensor:{}] {} {:.3f} out of range (0.01, 1.0] - clamped to {:.3f}",
                name_, what, v, c);
        }
        return c;
    };

    emissivity_     = clampUnit("emissivity", emissivity);
    transmissivity_ = clampUnit("transmissivity", transmissivity);
    // Unclamped: below -273.15 is the documented "camera measures its own ambient" sentinel.
    ambient_c_      = reflected_c;
}

} // namespace sensors
