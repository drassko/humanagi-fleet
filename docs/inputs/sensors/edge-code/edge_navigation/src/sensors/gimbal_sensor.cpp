/**
 * @file gimbal_sensor.cpp
 * @brief GimbalSensor implementation
 */

#include "sensors/gimbal_sensor.hpp"
#include "navigation/logger.hpp"
#include "navigation/config.hpp"
#include "hardware/ptu_driver.hpp"

#include <chrono>
#include <cmath>
#include <mutex>
#include <thread>

namespace sensors {

using namespace navigation;

GimbalSensor::GimbalSensor(const std::string& name)
    : name_(name), current_pose_(0.0f, 0.0f) {}

GimbalSensor::~GimbalSensor() = default;

Result<void, SensorError> GimbalSensor::initialize() {
    Logger::info("[GimbalSensor:{}] Initializing PTU driver...", name_);

    // Held for the whole function. The make_unique below REPLACES ptu_driver_,
    // destroying the previous PTU2Driver and modbus_free()ing its context. The
    // gRPC debug path calls this (robot_agent.cpp, runPtuHardwareTest) while the
    // mission thread may be inside modbus_read_registers on that same context --
    // a use-after-free, not merely interleaved Modbus frames.
    std::lock_guard<std::mutex> lock(ptu_mutex_);

    // Load config from navigation_config.json
    auto& config = Config::instance();
    hardware::PTU2Driver::Config driver_config;
    driver_config.serial_port = config.getPtuSerialPort();
    driver_config.baudrate = config.getPtuBaudrate();
    driver_config.slave_id = config.getPtuSlaveId();
    driver_config.timeout_sec = config.getPtuTimeout();
    driver_config.yaw_min = config.getGimbalPanMin();
    driver_config.yaw_max = config.getGimbalPanMax();
    driver_config.pitch_min = config.getGimbalTiltMin();
    driver_config.pitch_max = config.getGimbalTiltMax();

    ptu_driver_ = std::make_unique<hardware::PTU2Driver>(driver_config);

    auto result = ptu_driver_->connect();
    if (result.isError()) {
        Logger::error("[GimbalSensor:{}] PTU connection failed: {}",
                     name_, result.errorMessage());
        return result;
    }

    initialized_ = true;
    Logger::info("[GimbalSensor:{}] PTU driver initialized", name_);
    return Result<void, SensorError>::Ok();
}

bool GimbalSensor::isReady() const {
    return initialized_;
}

Result<void, SensorError> GimbalSensor::trigger() {
    // Gimbal sensor doesn't have a generic trigger - use setPose() instead
    return Result<void, SensorError>::Err(SensorError::NOT_SUPPORTED,
        "Use setPose() for gimbal control");
}

Result<void, SensorError> GimbalSensor::setPose(const GimbalPose& pose) {
    if (!isReady()) {
        return Result<void, SensorError>::Err(SensorError::NOT_INITIALIZED,
            "Gimbal not initialized");
    }

    // Validate angles against configuration
    auto& config = Config::instance();
    float pan_min = config.getGimbalPanMin();
    float pan_max = config.getGimbalPanMax();
    float tilt_min = config.getGimbalTiltMin();
    float tilt_max = config.getGimbalTiltMax();

    if (pose.pan_deg < pan_min || pose.pan_deg > pan_max) {
        return Result<void, SensorError>::Err(SensorError::INVALID_PARAMETERS,
            fmt::format("Pan angle {:.1f}° outside range [{:.1f}, {:.1f}]",
                       pose.pan_deg, pan_min, pan_max));
    }

    if (pose.tilt_deg < tilt_min || pose.tilt_deg > tilt_max) {
        return Result<void, SensorError>::Err(SensorError::INVALID_PARAMETERS,
            fmt::format("Tilt angle {:.1f}° outside range [{:.1f}, {:.1f}]",
                       pose.tilt_deg, tilt_min, tilt_max));
    }

    Logger::info("[GimbalSensor:{}] Setting pose: pan={:.1f}°, tilt={:.1f}°",
                name_, pose.pan_deg, pose.tilt_deg);

    // Held across move() AND verifyPose(). move() alone is up to seven Modbus
    // round-trips plus a travel sleep with a speed backup/restore around it, and
    // the verify poll that follows must observe the pose this call commanded --
    // not one a concurrent caller sent in between.
    std::lock_guard<std::mutex> lock(ptu_mutex_);

    // Re-check under the lock: shutdown() may have run since isReady() above.
    if (!initialized_.load() || !ptu_driver_) {
        return Result<void, SensorError>::Err(SensorError::NOT_INITIALIZED,
            "Gimbal not initialized");
    }

    // Terminology mapping: pan → yaw (horizontal), tilt → pitch (vertical)
    auto result = ptu_driver_->move(pose.pan_deg, pose.tilt_deg);
    if (result.isError()) {
        Logger::error("[GimbalSensor:{}] PTU move failed: {}",
                     name_, result.errorMessage());
        return result;
    }

    if (!config.getGimbalVerifyEnabled()) {
        current_pose_ = pose;
        Logger::info("[GimbalSensor:{}] Pose set successfully", name_);
        return Result<void, SensorError>::Ok();
    }

    verifyPose(pose);
    return Result<void, SensorError>::Ok();
}

void GimbalSensor::verifyPose(const GimbalPose& commanded) {
    // PRECONDITION: called from setPose() with ptu_mutex_ already held. The mutex
    // is non-recursive -- do not lock here.
    //
    // PTU2Driver::move() is open loop - it sleeps for an estimated travel time and
    // returns without checking arrival, so a gimbal that is mechanically stuck but
    // ACKs its command would otherwise report exactly what it was told. Read the
    // measured angles back and record those instead.
    //
    // Divergence is reported as a warning only; the measurement step is never failed
    // on it. current_pose_ always ends up holding measured angles when they are
    // readable, so it describes where the gimbal is rather than where it was sent.
    auto& config = Config::instance();
    const float tolerance_deg = config.getGimbalPositionToleranceDeg();
    const auto timeout = std::chrono::milliseconds(config.getGimbalVerifyTimeoutMs());
    const auto poll_interval = std::chrono::milliseconds(100);

    const auto deadline = std::chrono::steady_clock::now() + timeout;
    float measured_pan = 0.0f;
    float measured_tilt = 0.0f;

    while (true) {
        auto yaw = ptu_driver_->getYaw();
        auto pitch = ptu_driver_->getPitch();

        if (yaw.isError() || pitch.isError()) {
            Logger::warn("[GimbalSensor:{}] Position readback failed ({}); reporting "
                        "commanded pose pan={:.1f}°, tilt={:.1f}°",
                        name_,
                        yaw.isError() ? yaw.errorMessage() : pitch.errorMessage(),
                        commanded.pan_deg, commanded.tilt_deg);
            current_pose_ = commanded;
            return;
        }

        measured_pan = yaw.value();
        measured_tilt = pitch.value();

        if (std::abs(measured_pan - commanded.pan_deg) <= tolerance_deg &&
            std::abs(measured_tilt - commanded.tilt_deg) <= tolerance_deg) {
            current_pose_ = GimbalPose(measured_pan, measured_tilt);
            Logger::info("[GimbalSensor:{}] Pose set successfully: measured pan={:.1f}°, "
                        "tilt={:.1f}° (commanded {:.1f}°, {:.1f}°)",
                        name_, measured_pan, measured_tilt,
                        commanded.pan_deg, commanded.tilt_deg);
            return;
        }

        if (std::chrono::steady_clock::now() >= deadline) {
            break;
        }
        std::this_thread::sleep_for(poll_interval);
    }

    Logger::warn("[GimbalSensor:{}] Gimbal did not reach commanded pose within {}ms: "
                "commanded pan={:.1f}°, tilt={:.1f}° but measured pan={:.1f}°, tilt={:.1f}° "
                "(tolerance {:.1f}°) - check for an obstruction or a stuck axis",
                name_, config.getGimbalVerifyTimeoutMs(),
                commanded.pan_deg, commanded.tilt_deg,
                measured_pan, measured_tilt, tolerance_deg);
    current_pose_ = GimbalPose(measured_pan, measured_tilt);
}

void GimbalSensor::shutdown() {
    Logger::info("[GimbalSensor:{}] Shutting down PTU driver", name_);

    std::lock_guard<std::mutex> lock(ptu_mutex_);
    if (ptu_driver_) {
        ptu_driver_->disconnect();
    }
    initialized_ = false;
}

PtuDiagnostics GimbalSensor::readDiagnostics() const {
    PtuDiagnostics diag;

    // One critical section for all four reads, so the snapshot cannot be
    // interleaved with a mission-thread setPose() on the same serial port.
    std::lock_guard<std::mutex> lock(ptu_mutex_);
    if (!initialized_.load() || !ptu_driver_) {
        return diag;  // every *_ok stays false
    }

    auto sn = ptu_driver_->getSerialNumber();
    if (sn.isOk()) {
        diag.serial_ok = true;
        diag.serial = sn.value();
    }

    auto speed = ptu_driver_->getSpeed();
    if (speed.isOk()) {
        diag.speed_ok = true;
        diag.speed_deg_s = speed.value();
    }

    auto yaw_temp = ptu_driver_->getYawTemp();
    if (yaw_temp.isOk()) {
        diag.yaw_temp_ok = true;
        diag.yaw_temp_c = yaw_temp.value();
    }

    auto pitch_temp = ptu_driver_->getPitchTemp();
    if (pitch_temp.isOk()) {
        diag.pitch_temp_ok = true;
        diag.pitch_temp_c = pitch_temp.value();
    }

    return diag;
}

} // namespace sensors
