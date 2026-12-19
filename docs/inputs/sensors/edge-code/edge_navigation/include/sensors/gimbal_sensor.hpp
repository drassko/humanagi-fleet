/**
 * @file gimbal_sensor.hpp
 * @brief Gimbal pan/tilt control sensor
 */

#ifndef GIMBAL_SENSOR_HPP
#define GIMBAL_SENSOR_HPP

#include "sensors/sensor_interface.hpp"
#include <atomic>
#include <memory>
#include <mutex>
#include <string>

// Forward declarations
namespace hardware {
    class PTU2Driver;
}

namespace sensors {

/**
 * @struct GimbalPose
 * @brief Gimbal pan/tilt position
 */
struct GimbalPose {
    float pan_deg;   ///< Pan angle in degrees
    float tilt_deg;  ///< Tilt angle in degrees

    GimbalPose(float pan = 0.0f, float tilt = 0.0f)
        : pan_deg(pan), tilt_deg(tilt) {}
};

/**
 * @struct PtuDiagnostics
 * @brief One consistent snapshot of the PTU's housekeeping registers
 *
 * Every field carries its own `*_ok` flag because each is a separate Modbus
 * round-trip that can fail independently. A false flag means that read did not
 * answer; the paired value is then unspecified and must not be reported.
 */
struct PtuDiagnostics {
    bool serial_ok = false;
    std::string serial;

    bool speed_ok = false;
    int speed_deg_s = 0;

    bool yaw_temp_ok = false;
    float yaw_temp_c = 0.0f;

    bool pitch_temp_ok = false;
    float pitch_temp_c = 0.0f;
};

/**
 * @class GimbalSensor
 * @brief Gimbal pan/tilt control sensor
 *
 * Sets gimbal pose (pan/tilt angles).
 *
 * @par Thread safety
 * `PTU2Driver` is not thread-safe (`hardware/ptu_driver.hpp:24`) and every one of
 * its operations is a Modbus RTU round-trip on a single serial fd. **This class is
 * that driver's designated synchronizer:** `ptu_mutex_` below is the external
 * synchronization the driver's contract requires, and no code outside this class
 * may hold a `PTU2Driver*`. Public methods are safe to call from the mission thread
 * and the gRPC thread concurrently; individual calls serialize, and compound
 * sequences that must not interleave (`setPose`'s move-then-verify, `initialize`'s
 * driver replacement) are held for their whole duration.
 *
 * @note The mutex is process-local. It does not exclude `tools/ptu_test`, which
 *       opens its own `PTU2Driver` on the same `/dev/pan_tilt` from a separate
 *       process; only an advisory `flock` would. See DRIFT.md §11 #5.
 */
class GimbalSensor : public ISensor {
public:
    explicit GimbalSensor(const std::string& name = "gimbal");

    // Declared here and defined in the .cpp: the unique_ptr below holds a
    // forward-declared PTU2Driver, so the implicit destructor would force every
    // includer of this header to also include ptu_driver.hpp.
    ~GimbalSensor();

    navigation::Result<void, navigation::SensorError> initialize() override;
    bool isReady() const override;
    navigation::Result<void, navigation::SensorError> trigger() override;
    std::string getType() const override { return "gimbal"; }
    std::string getName() const override { return name_; }
    void shutdown() override;
    bool producesDataFile() const override { return false; }

    /**
     * @brief Set gimbal pose
     * @param pose Pan/tilt angles in degrees
     * @return Ok if successful, Err if angles out of range
     *
     * When gimbal_verify_enabled is set, the reached position is read back and any
     * divergence beyond gimbal_position_tolerance_deg is logged as a warning. The
     * move is never failed on that divergence.
     */
    navigation::Result<void, navigation::SensorError> setPose(const GimbalPose& pose);

    /**
     * @brief Get current gimbal pose
     * @return Measured pan/tilt angles, falling back to the last commanded pose if
     *         readback is disabled or the PTU did not answer
     */
    GimbalPose getCurrentPose() const { return current_pose_; }

    /**
     * @brief Read the PTU's housekeeping registers as one snapshot
     * @return Serial number, speed and both axis temperatures, each flagged with
     *         whether its read succeeded. All-false if the gimbal is not initialized.
     *
     * The four reads are taken in a single critical section, so they cannot be
     * interleaved with a mission-thread `setPose()` on the same serial port. This
     * replaces the former `getPtuDriver()` accessor, which handed the raw,
     * unsynchronized driver to its caller.
     */
    PtuDiagnostics readDiagnostics() const;

private:
    /**
     * @brief Poll the PTU until it reports the commanded pose, then record what it read
     * @param commanded The pose that was just sent to the driver
     *
     * Always sets current_pose_ and never fails: a gimbal that did not arrive is
     * reported through Logger::warn, not through the return value.
     */
    void verifyPose(const GimbalPose& commanded);

    std::string name_;
    /// Atomic because isReady() reads it without ptu_mutex_ (so a readiness poll
    /// never blocks behind a multi-second move) while initialize()/shutdown()
    /// write it holding the lock.
    std::atomic<bool> initialized_{false};
    GimbalPose current_pose_;
    std::unique_ptr<hardware::PTU2Driver> ptu_driver_;

    /// Serializes every access to ptu_driver_, including its construction and
    /// destruction in initialize(). See the class-level thread-safety note.
    /// Non-recursive: private helpers (verifyPose) are called already holding it
    /// and must not re-acquire.
    mutable std::mutex ptu_mutex_;
};

} // namespace sensors

#endif // GIMBAL_SENSOR_HPP
