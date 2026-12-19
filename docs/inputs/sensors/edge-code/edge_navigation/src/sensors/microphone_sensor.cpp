/**
 * @file microphone_sensor.cpp
 * @brief MicrophoneSensor implementation — records via arecord
 */

#include "sensors/microphone_sensor.hpp"
#include "navigation/logger.hpp"
#include <unistd.h>
#include <cstdio>
#include <array>
#include <sys/wait.h>

namespace sensors {

using namespace navigation;

MicrophoneSensor::MicrophoneSensor(const std::string& name)
    : name_(name), default_params_(15.0f, 384000, 1) {}

Result<void, SensorError> MicrophoneSensor::initialize() {
    Logger::info("[MicrophoneSensor:{}] Initializing...", name_);

    if (access("/usr/bin/arecord", X_OK) != 0) {
        Logger::warn("[MicrophoneSensor:{}] arecord not found or not executable at /usr/bin/arecord", name_);
        Logger::warn("[MicrophoneSensor:{}] Marking as initialized anyway; recording will fail at trigger time", name_);
    } else {
        Logger::info("[MicrophoneSensor:{}] arecord found", name_);
    }

    initialized_ = true;
    Logger::info("[MicrophoneSensor:{}] Initialized successfully", name_);
    return Result<void, SensorError>::Ok();
}

bool MicrophoneSensor::isReady() const {
    return initialized_;
}

void MicrophoneSensor::setOutputConfig(const SensorOutputConfig& config) {
    output_config_ = config;
}

Result<void, SensorError> MicrophoneSensor::trigger() {
    return record(default_params_);
}

Result<void, SensorError> MicrophoneSensor::record(const MicrophoneParams& params) {
    if (!isReady()) {
        return Result<void, SensorError>::Err(SensorError::NOT_INITIALIZED,
            "Microphone not initialized");
    }

    if (output_config_.file_prefix.empty()) {
        return Result<void, SensorError>::Err(SensorError::CAPTURE_FAILED,
            "No file prefix set - call setOutputConfig() before trigger()");
    }

    if (params.duration_sec <= 0.0f) {
        return Result<void, SensorError>::Err(SensorError::INVALID_PARAMETERS,
            fmt::format("Invalid duration: {:.1f} seconds", params.duration_sec));
    }

    std::string wav_path = output_config_.output_dir + "/" + output_config_.file_prefix + ".wav";

    // arecord -D hw:1,0 -d <sec> -c <channels> -f S16_LE -r <rate> <output.wav>,
    // under timeout(1): popen + fgets has no cancel poll, so a wedged audio device
    // would block this thread past CancelMission and EmergencyStop. Exit 124
    // (timed out) lands in the non-zero exit branch below.
    const int timeout_sec = static_cast<int>(params.duration_sec) + RECORD_TIMEOUT_MARGIN_SEC;
    std::string cmd = "timeout -k 5 " + std::to_string(timeout_sec) + " arecord -D hw:1,0"
        " -d " + std::to_string(static_cast<int>(params.duration_sec)) +
        " -c " + std::to_string(params.num_channels) +
        " -f S16_LE"
        " -r " + std::to_string(params.sample_rate_hz) +
        " '" + wav_path + "' 2>&1";

    Logger::info("[MicrophoneSensor:{}] Recording {:.0f}s → {}", name_, params.duration_sec, wav_path);

    FILE* pipe = popen(cmd.c_str(), "r");
    if (!pipe) {
        return Result<void, SensorError>::Err(SensorError::CAPTURE_FAILED,
            "Failed to execute arecord");
    }

    std::array<char, 256> buffer;
    std::string output;
    while (fgets(buffer.data(), buffer.size(), pipe) != nullptr) {
        output += buffer.data();
    }

    int status = pclose(pipe);

    if (!output.empty()) {
        Logger::info("[MicrophoneSensor:{}] arecord output:\n{}", name_, output);
    }

    if (status == -1) {
        Logger::error("[MicrophoneSensor:{}] pclose() failed", name_);
        return Result<void, SensorError>::Err(SensorError::CAPTURE_FAILED, "pclose() failed");
    }

    if (!WIFEXITED(status)) {
        std::string err_msg = "arecord killed by signal " + std::to_string(WTERMSIG(status));
        Logger::error("[MicrophoneSensor:{}] {}", name_, err_msg);
        return Result<void, SensorError>::Err(SensorError::CAPTURE_FAILED, err_msg);
    }

    int exit_code = WEXITSTATUS(status);
    if (exit_code != 0) {
        std::string err_msg = exit_code == 124
            ? "arecord timed out after " + std::to_string(timeout_sec) + "s"
            : "arecord exited with code " + std::to_string(exit_code);
        Logger::error("[MicrophoneSensor:{}] {}", name_, err_msg);
        return Result<void, SensorError>::Err(SensorError::CAPTURE_FAILED, err_msg);
    }

    Logger::info("[MicrophoneSensor:{}] Recording complete: {}", name_, wav_path);
    return Result<void, SensorError>::Ok();
}

void MicrophoneSensor::shutdown() {
    Logger::info("[MicrophoneSensor:{}] Shutting down", name_);
    initialized_ = false;
}

} // namespace sensors
