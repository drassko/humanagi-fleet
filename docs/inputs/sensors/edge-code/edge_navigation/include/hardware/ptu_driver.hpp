#ifndef HARDWARE_PTU_DRIVER_HPP
#define HARDWARE_PTU_DRIVER_HPP

#include "navigation/errors.hpp"

#include <modbus/modbus.h>
#include <array>
#include <cstdint>
#include <string>

namespace hardware {

/**
 * @brief Hardware driver for IQR PTU-2 pan-tilt unit via Modbus RTU
 *
 * This class provides a clean interface to the PTU-2 gimbal hardware,
 * wrapping libmodbus operations and converting exceptions to Result<T, E>.
 *
 * Coordinate system:
 * - Yaw (horizontal): -60° to +60° (left to right)
 * - Pitch (vertical): -60° to +60° (down to up)
 * - Speed: 0-30 deg/s
 *
 * Thread safety: Not thread-safe. External synchronization required.
 *
 * In this system that synchronization is `sensors::GimbalSensor::ptu_mutex_`
 * (`include/sensors/gimbal_sensor.hpp`). GimbalSensor is the sole owner of a
 * PTU2Driver instance in the navigator process and holds that mutex across every
 * driver call, including the compound move-then-verify in setPose() and the
 * driver replacement in initialize(). Do not add another accessor that hands a
 * PTU2Driver* out of GimbalSensor -- that is exactly what getPtuDriver() did, and
 * it is why the gRPC debug thread could modbus_free() a context the mission
 * thread was reading.
 *
 * The mutex is process-local. `tools/ptu_test` opens its own PTU2Driver on the
 * same /dev/pan_tilt from a separate process and is NOT excluded by it; only an
 * advisory flock would be. See DRIFT.md §11 #5.
 */
class PTU2Driver {
public:
    /**
     * @brief Configuration for PTU2 hardware connection
     */
    struct Config {
        std::string serial_port = "/dev/pan_tilt";  // Serial device path
        int baudrate = 115200;                       // Baud rate (typically 115200)
        int slave_id = 1;                            // Modbus slave ID
        double timeout_sec = 1.0;                    // Response timeout in seconds

        // Hardware angle limits (matches IQR PTU-2 specifications)
        float yaw_min = -60.0f;
        float yaw_max = 60.0f;
        float pitch_min = -60.0f;
        float pitch_max = 60.0f;
    };

    /**
     * @brief Construct PTU2 driver (does NOT connect automatically)
     * @param config Hardware connection configuration
     */
    explicit PTU2Driver(const Config& config);

    /**
     * @brief Destructor - automatically disconnects if connected
     */
    ~PTU2Driver();

    // Disable copy/move (manages raw Modbus context)
    PTU2Driver(const PTU2Driver&) = delete;
    PTU2Driver& operator=(const PTU2Driver&) = delete;
    PTU2Driver(PTU2Driver&&) = delete;
    PTU2Driver& operator=(PTU2Driver&&) = delete;

    // ========================================================================
    // Connection Management
    // ========================================================================

    /**
     * @brief Connect to PTU hardware via Modbus RTU
     * @return Ok() on success, Err() with HARDWARE_FAULT on failure
     */
    navigation::Result<void, navigation::SensorError> connect();

    /**
     * @brief Disconnect from PTU hardware
     */
    void disconnect();

    /**
     * @brief Check if connected to hardware
     */
    bool isConnected() const { return connected_; }

    // ========================================================================
    // Position Control
    // ========================================================================

    /**
     * @brief Set yaw (horizontal) position
     * @param degrees Target yaw angle in degrees (hardware limits: -60 to +60)
     * @return Ok() on success, Err() with OUT_OF_RANGE or HARDWARE_FAULT
     */
    navigation::Result<void, navigation::SensorError> setYaw(float degrees);

    /**
     * @brief Set pitch (vertical) position
     * @param degrees Target pitch angle in degrees (hardware limits: -60 to +60)
     * @return Ok() on success, Err() with OUT_OF_RANGE or HARDWARE_FAULT
     */
    navigation::Result<void, navigation::SensorError> setPitch(float degrees);

    /**
     * @brief Move to target yaw/pitch position (blocking)
     *
     * This method:
     * 1. Sets target angles (commands registers 7, 8)
     * 2. Calculates motion time based on current speed
     * 3. Blocks until motion completes
     *
     * @param yaw Target yaw angle in degrees
     * @param pitch Target pitch angle in degrees
     * @param speed Optional speed override (0-30 deg/s, -1 to use current speed)
     * @return Ok() on success, Err() on validation or hardware failure
     */
    navigation::Result<void, navigation::SensorError> move(
        float yaw,
        float pitch,
        int speed = -1
    );

    // ========================================================================
    // Position Readback
    // ========================================================================

    /**
     * @brief Read current yaw position from hardware
     * @return Ok(angle) on success, Err() on hardware failure
     */
    navigation::Result<float, navigation::SensorError> getYaw() const;

    /**
     * @brief Read current pitch position from hardware
     * @return Ok(angle) on success, Err() on hardware failure
     */
    navigation::Result<float, navigation::SensorError> getPitch() const;

    // ========================================================================
    // Motion Parameters
    // ========================================================================

    /**
     * @brief Set motion speed
     * @param speed Speed in degrees/second (0-30)
     * @return Ok() on success, Err() with OUT_OF_RANGE or HARDWARE_FAULT
     */
    navigation::Result<void, navigation::SensorError> setSpeed(int speed);

    /**
     * @brief Get current motion speed
     * @return Ok(speed) on success, Err() on hardware failure
     */
    navigation::Result<int, navigation::SensorError> getSpeed() const;

    // ========================================================================
    // Diagnostics
    // ========================================================================

    /**
     * @brief Get device serial number string
     * @return Ok(serial) on success, Err() on hardware failure
     */
    navigation::Result<std::string, navigation::SensorError> getSerialNumber() const;

    /**
     * @brief Get yaw motor temperature in Celsius
     * @return Ok(temp) on success, Err() on hardware failure
     */
    navigation::Result<float, navigation::SensorError> getYawTemp() const;

    /**
     * @brief Get pitch motor temperature in Celsius
     * @return Ok(temp) on success, Err() on hardware failure
     */
    navigation::Result<float, navigation::SensorError> getPitchTemp() const;

    /**
     * @brief Reset zero position
     * @return Ok() on success, Err() on hardware failure
     */
    navigation::Result<void, navigation::SensorError> setZero();

private:
    // ========================================================================
    // Internal Modbus Operations
    // ========================================================================

    /**
     * @brief Read unsigned 16-bit register
     * @param addr Register address
     * @return Ok(value) on success, Err() on read failure
     */
    navigation::Result<uint16_t, navigation::SensorError> readU16(int addr) const;

    /**
     * @brief Read signed 16-bit register
     * @param addr Register address
     * @return Ok(value) on success, Err() on read failure
     */
    navigation::Result<int16_t, navigation::SensorError> readS16(int addr) const;

    /**
     * @brief Write unsigned 16-bit register
     * @param addr Register address
     * @param val Value to write
     * @return Ok() on success, Err() on write failure
     */
    navigation::Result<void, navigation::SensorError> writeU16(int addr, uint16_t val) const;

    /**
     * @brief Cleanup Modbus context (safe to call multiple times)
     */
    void cleanup();

    // ========================================================================
    // Member Variables
    // ========================================================================

    modbus_t* ctx_{nullptr};     // Modbus RTU context
    Config config_;              // Hardware configuration
    bool connected_{false};      // Connection state
};

} // namespace hardware

#endif // HARDWARE_PTU_DRIVER_HPP
