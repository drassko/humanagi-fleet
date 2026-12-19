#include "hardware/ptu_driver.hpp"
#include "navigation/logger.hpp"

#include <fmt/format.h>
#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <iomanip>
#include <sstream>
#include <stdexcept>
#include <thread>
#include <cerrno>
#include <cstring>

namespace hardware {

using namespace navigation;

// ============================================================================
// Constructor / Destructor
// ============================================================================

PTU2Driver::PTU2Driver(const Config& config)
    : config_(config)
{
    Logger::debug("[PTU2Driver] Created with port={}, baudrate={}, slave_id={}",
                 config_.serial_port, config_.baudrate, config_.slave_id);
}

PTU2Driver::~PTU2Driver() {
    disconnect();
}

// ============================================================================
// Connection Management
// ============================================================================

Result<void, SensorError> PTU2Driver::connect() {
    if (connected_) {
        return Result<void, SensorError>::Ok();
    }

    try {
        // Create Modbus RTU context
        ctx_ = modbus_new_rtu(
            config_.serial_port.c_str(),
            config_.baudrate,
            'N',  // parity: None
            8,    // data bits
            1     // stop bits
        );

        if (!ctx_) {
            return Result<void, SensorError>::Err(
                SensorError::HARDWARE_FAULT,
                fmt::format("modbus_new_rtu failed: {}", std::strerror(errno)));
        }

        // Set timeouts (convert double seconds to sec/usec)
        uint32_t sec = static_cast<uint32_t>(config_.timeout_sec);
        uint32_t usec = static_cast<uint32_t>((config_.timeout_sec - sec) * 1e6);
        modbus_set_response_timeout(ctx_, sec, usec);
        modbus_set_byte_timeout(ctx_, sec, usec);

        // Set slave ID
        if (modbus_set_slave(ctx_, config_.slave_id) != 0) {
            cleanup();
            return Result<void, SensorError>::Err(
                SensorError::HARDWARE_FAULT,
                fmt::format("modbus_set_slave failed: {}", std::strerror(errno)));
        }

        // Connect to device
        if (modbus_connect(ctx_) != 0) {
            std::string err = modbus_strerror(errno);
            cleanup();
            return Result<void, SensorError>::Err(
                SensorError::HARDWARE_FAULT,
                fmt::format("modbus_connect failed: {}", err));
        }

        // Critical: Use RS232 mode to disable RTS/CTS hardware flow control
        // (required for most USB-serial adapters with Modbus RTU)
        modbus_rtu_set_serial_mode(ctx_, MODBUS_RTU_RS232);

        connected_ = true;
        Logger::info("[PTU2Driver] Connected to {} @ {} baud",
                    config_.serial_port, config_.baudrate);

        return Result<void, SensorError>::Ok();

    } catch (const std::exception& e) {
        cleanup();
        return Result<void, SensorError>::Err(
            SensorError::HARDWARE_FAULT,
            fmt::format("Connection exception: {}", e.what()));
    }
}

void PTU2Driver::disconnect() {
    if (connected_) {
        Logger::info("[PTU2Driver] Disconnecting from {}", config_.serial_port);
        cleanup();
        connected_ = false;
    }
}

void PTU2Driver::cleanup() {
    if (ctx_) {
        modbus_close(ctx_);
        modbus_free(ctx_);
        ctx_ = nullptr;
    }
}

// ============================================================================
// Position Control
// ============================================================================

Result<void, SensorError> PTU2Driver::setYaw(float degrees) {
    if (!connected_) {
        return Result<void, SensorError>::Err(
            SensorError::NOT_INITIALIZED,
            "PTU not connected");
    }

    if (degrees < config_.yaw_min || degrees > config_.yaw_max) {
        return Result<void, SensorError>::Err(
            SensorError::INVALID_PARAMETERS,
            fmt::format("Yaw {:.1f}° outside range [{:.1f}, {:.1f}]",
                       degrees, config_.yaw_min, config_.yaw_max));
    }

    // Convert degrees to register value (centidegrees)
    int16_t raw = static_cast<int16_t>(std::lround(degrees * 100.0));

    // Write to command register 7 (yaw target)
    auto result = writeU16(7, static_cast<uint16_t>(raw));
    if (result.isError()) {
        return Result<void, SensorError>::Err(
            result.error(),
            fmt::format("setYaw failed: {}", result.errorMessage()));
    }

    return Result<void, SensorError>::Ok();
}

Result<void, SensorError> PTU2Driver::setPitch(float degrees) {
    if (!connected_) {
        return Result<void, SensorError>::Err(
            SensorError::NOT_INITIALIZED,
            "PTU not connected");
    }

    if (degrees < config_.pitch_min || degrees > config_.pitch_max) {
        return Result<void, SensorError>::Err(
            SensorError::INVALID_PARAMETERS,
            fmt::format("Pitch {:.1f}° outside range [{:.1f}, {:.1f}]",
                       degrees, config_.pitch_min, config_.pitch_max));
    }

    // Convert degrees to register value (centidegrees)
    int16_t raw = static_cast<int16_t>(std::lround(degrees * 100.0));

    // Write to command register 8 (pitch target)
    auto result = writeU16(8, static_cast<uint16_t>(raw));
    if (result.isError()) {
        return Result<void, SensorError>::Err(
            result.error(),
            fmt::format("setPitch failed: {}", result.errorMessage()));
    }

    return Result<void, SensorError>::Ok();
}

Result<void, SensorError> PTU2Driver::move(float yaw, float pitch, int speed) {
    if (!connected_) {
        return Result<void, SensorError>::Err(
            SensorError::NOT_INITIALIZED,
            "PTU not connected");
    }

    // Backup current speed if override specified
    int speed_backup = 0;
    if (speed >= 0) {
        auto current_speed = getSpeed();
        if (current_speed.isError()) {
            return Result<void, SensorError>::Err(
                current_speed.error(),
                fmt::format("Failed to read current speed: {}", current_speed.errorMessage()));
        }
        speed_backup = current_speed.value();

        auto set_result = setSpeed(speed);
        if (set_result.isError()) {
            return set_result;
        }
    }

    // Set target positions
    auto yaw_result = setYaw(yaw);
    if (yaw_result.isError()) {
        if (speed >= 0) setSpeed(speed_backup);  // Restore speed
        return yaw_result;
    }

    auto pitch_result = setPitch(pitch);
    if (pitch_result.isError()) {
        if (speed >= 0) setSpeed(speed_backup);  // Restore speed
        return pitch_result;
    }

    // Read current positions (registers 12, 13)
    auto current_yaw = getYaw();
    auto current_pitch = getPitch();

    if (current_yaw.isError() || current_pitch.isError()) {
        if (speed >= 0) setSpeed(speed_backup);  // Restore speed
        return Result<void, SensorError>::Err(
            SensorError::HARDWARE_FAULT,
            "Failed to read current position for move timing");
    }

    // Get current speed for timing calculation
    auto spd_result = getSpeed();
    if (spd_result.isError()) {
        if (speed >= 0) setSpeed(speed_backup);  // Restore speed
        return Result<void, SensorError>::Err(
            spd_result.error(),
            spd_result.errorMessage());
    }

    int spd = spd_result.value();
    if (spd <= 0) {
        if (speed >= 0) setSpeed(speed_backup);  // Restore speed
        return Result<void, SensorError>::Err(
            SensorError::INVALID_PARAMETERS,
            "Speed is 0; cannot compute move time");
    }

    // Calculate motion time (max of yaw and pitch travel)
    float delta_yaw = std::abs(yaw - current_yaw.value());
    float delta_pitch = std::abs(pitch - current_pitch.value());
    float max_delta = std::max(delta_yaw, delta_pitch);
    double seconds = max_delta / static_cast<double>(spd);

    Logger::debug("[PTU2Driver] Moving to yaw={:.1f}°, pitch={:.1f}°, "
                 "distance={:.1f}°, speed={}°/s, time={:.2f}s",
                 yaw, pitch, max_delta, spd, seconds);

    // Block until motion completes
    std::this_thread::sleep_for(std::chrono::duration<double>(seconds));

    // Restore original speed if overridden
    if (speed >= 0) {
        auto restore_result = setSpeed(speed_backup);
        if (restore_result.isError()) {
            Logger::warn("[PTU2Driver] Failed to restore speed: {}",
                        restore_result.errorMessage());
        }
    }

    return Result<void, SensorError>::Ok();
}

// ============================================================================
// Position Readback
// ============================================================================

Result<float, SensorError> PTU2Driver::getYaw() const {
    if (!connected_) {
        return Result<float, SensorError>::Err(
            SensorError::NOT_INITIALIZED,
            "PTU not connected");
    }

    // Read from register 12 (current yaw position in centidegrees)
    auto raw = readS16(12);
    if (raw.isError()) {
        return Result<float, SensorError>::Err(
            raw.error(),
            fmt::format("getYaw failed: {}", raw.errorMessage()));
    }

    float degrees = static_cast<float>(raw.value()) / 100.0f;
    return Result<float, SensorError>::Ok(degrees);
}

Result<float, SensorError> PTU2Driver::getPitch() const {
    if (!connected_) {
        return Result<float, SensorError>::Err(
            SensorError::NOT_INITIALIZED,
            "PTU not connected");
    }

    // Read from register 13 (current pitch position in centidegrees)
    auto raw = readS16(13);
    if (raw.isError()) {
        return Result<float, SensorError>::Err(
            raw.error(),
            fmt::format("getPitch failed: {}", raw.errorMessage()));
    }

    float degrees = static_cast<float>(raw.value()) / 100.0f;
    return Result<float, SensorError>::Ok(degrees);
}

// ============================================================================
// Motion Parameters
// ============================================================================

Result<void, SensorError> PTU2Driver::setSpeed(int speed) {
    if (!connected_) {
        return Result<void, SensorError>::Err(
            SensorError::NOT_INITIALIZED,
            "PTU not connected");
    }

    if (speed < 0 || speed > 30) {
        return Result<void, SensorError>::Err(
            SensorError::INVALID_PARAMETERS,
            fmt::format("Speed {} outside range [0, 30]", speed));
    }

    // Write to register 6 (motion speed)
    auto result = writeU16(6, static_cast<uint16_t>(speed));
    if (result.isError()) {
        return Result<void, SensorError>::Err(
            result.error(),
            fmt::format("setSpeed failed: {}", result.errorMessage()));
    }

    return Result<void, SensorError>::Ok();
}

Result<int, SensorError> PTU2Driver::getSpeed() const {
    if (!connected_) {
        return Result<int, SensorError>::Err(
            SensorError::NOT_INITIALIZED,
            "PTU not connected");
    }

    // Read from register 6 (current speed)
    auto raw = readU16(6);
    if (raw.isError()) {
        return Result<int, SensorError>::Err(
            raw.error(),
            fmt::format("getSpeed failed: {}", raw.errorMessage()));
    }

    return Result<int, SensorError>::Ok(static_cast<int>(raw.value()));
}

// ============================================================================
// Diagnostics
// ============================================================================

Result<std::string, SensorError> PTU2Driver::getSerialNumber() const {
    if (!connected_) {
        return Result<std::string, SensorError>::Err(
            SensorError::NOT_INITIALIZED,
            "PTU not connected");
    }

    // Read serial number from register 1
    auto sn_raw = readU16(1);
    if (sn_raw.isError()) {
        return Result<std::string, SensorError>::Err(
            sn_raw.error(),
            fmt::format("getSerialNumber failed: {}", sn_raw.errorMessage()));
    }

    int sn_year = (sn_raw.value() & 0xF000) >> 12;
    int sn_num = (sn_raw.value() & 0x0FFF);

    // Read hardware version (register 2)
    auto hw_raw = readU16(2);
    if (hw_raw.isError()) {
        return Result<std::string, SensorError>::Err(
            hw_raw.error(),
            "Failed to read hardware version");
    }

    uint8_t hw_major = static_cast<uint8_t>(hw_raw.value() >> 8);
    uint8_t hw_minor = static_cast<uint8_t>(hw_raw.value() & 0xFF);

    // Read software version (register 3)
    auto sw_raw = readU16(3);
    if (sw_raw.isError()) {
        return Result<std::string, SensorError>::Err(
            sw_raw.error(),
            "Failed to read software version");
    }

    uint8_t sw_major = static_cast<uint8_t>(sw_raw.value() >> 8);
    uint8_t sw_minor = static_cast<uint8_t>(sw_raw.value() & 0xFF);

    // Format: PTU2{hw_major}{hw_minor}{sw_major}{sw_minor}{sn_year}{sn_num}
    std::ostringstream oss;
    oss << "PTU2"
        << static_cast<int>(hw_major) << static_cast<int>(hw_minor)
        << static_cast<int>(sw_major) << static_cast<int>(sw_minor)
        << sn_year
        << std::setw(4) << std::setfill('0') << sn_num;

    return Result<std::string, SensorError>::Ok(oss.str());
}

Result<float, SensorError> PTU2Driver::getYawTemp() const {
    if (!connected_) {
        return Result<float, SensorError>::Err(
            SensorError::NOT_INITIALIZED,
            "PTU not connected");
    }

    // Read from register 14 (yaw temperature in decidegrees C)
    auto raw = readU16(14);
    if (raw.isError()) {
        return Result<float, SensorError>::Err(
            raw.error(),
            fmt::format("getYawTemp failed: {}", raw.errorMessage()));
    }

    float temp = static_cast<float>(raw.value()) / 10.0f;
    return Result<float, SensorError>::Ok(temp);
}

Result<float, SensorError> PTU2Driver::getPitchTemp() const {
    if (!connected_) {
        return Result<float, SensorError>::Err(
            SensorError::NOT_INITIALIZED,
            "PTU not connected");
    }

    // Read from register 15 (pitch temperature in decidegrees C)
    auto raw = readU16(15);
    if (raw.isError()) {
        return Result<float, SensorError>::Err(
            raw.error(),
            fmt::format("getPitchTemp failed: {}", raw.errorMessage()));
    }

    float temp = static_cast<float>(raw.value()) / 10.0f;
    return Result<float, SensorError>::Ok(temp);
}

Result<void, SensorError> PTU2Driver::setZero() {
    if (!connected_) {
        return Result<void, SensorError>::Err(
            SensorError::NOT_INITIALIZED,
            "PTU not connected");
    }

    // Write 1 to register 5 to reset zero position
    auto result = writeU16(5, 1);
    if (result.isError()) {
        return Result<void, SensorError>::Err(
            result.error(),
            fmt::format("setZero failed: {}", result.errorMessage()));
    }

    return Result<void, SensorError>::Ok();
}

// ============================================================================
// Internal Modbus Operations
// ============================================================================

Result<uint16_t, SensorError> PTU2Driver::readU16(int addr) const {
    if (!ctx_) {
        return Result<uint16_t, SensorError>::Err(
            SensorError::NOT_INITIALIZED,
            "Modbus context is null");
    }

    try {
        uint16_t reg = 0;
        int rc = modbus_read_registers(ctx_, addr, 1, &reg);

        if (rc != 1) {
            return Result<uint16_t, SensorError>::Err(
                SensorError::HARDWARE_FAULT,
                fmt::format("modbus_read_registers failed at {}: {}",
                           addr, modbus_strerror(errno)));
        }

        return Result<uint16_t, SensorError>::Ok(reg);

    } catch (const std::exception& e) {
        return Result<uint16_t, SensorError>::Err(
            SensorError::HARDWARE_FAULT,
            fmt::format("Modbus read exception at {}: {}", addr, e.what()));
    }
}

Result<int16_t, SensorError> PTU2Driver::readS16(int addr) const {
    auto u_result = readU16(addr);
    if (u_result.isError()) {
        return Result<int16_t, SensorError>::Err(
            u_result.error(),
            u_result.errorMessage());
    }

    // Reinterpret bits as signed
    int16_t s = static_cast<int16_t>(u_result.value());
    return Result<int16_t, SensorError>::Ok(s);
}

Result<void, SensorError> PTU2Driver::writeU16(int addr, uint16_t val) const {
    if (!ctx_) {
        return Result<void, SensorError>::Err(
            SensorError::NOT_INITIALIZED,
            "Modbus context is null");
    }

    try {
        uint16_t values[1] = {val};
        int rc = modbus_write_registers(ctx_, addr, 1, values);

        if (rc != 1) {
            return Result<void, SensorError>::Err(
                SensorError::HARDWARE_FAULT,
                fmt::format("modbus_write_registers failed at {}: {}",
                           addr, modbus_strerror(errno)));
        }

        return Result<void, SensorError>::Ok();

    } catch (const std::exception& e) {
        return Result<void, SensorError>::Err(
            SensorError::HARDWARE_FAULT,
            fmt::format("Modbus write exception at {}: {}", addr, e.what()));
    }
}

} // namespace hardware
