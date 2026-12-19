/**
 * @file sensor_interface.hpp
 * @brief Public sensor API - ISensor interface, SensorManager, and factory
 *
 * This is the primary header for consumers that need sensor management
 * without depending on concrete sensor implementations.
 */

#ifndef SENSOR_INTERFACE_HPP
#define SENSOR_INTERFACE_HPP

#include <navigation/errors.hpp>
#include <string>
#include <memory>
#include <map>
#include <vector>
#include <functional>

namespace sensors {

// ============================================================================
// Sensor Output Configuration (for Edge Comms sidecar integration)
// ============================================================================

/**
 * @struct SensorOutputConfig
 * @brief Output path and naming configuration for sensor data files
 *
 * Set by MeasureCommand before each sensor trigger so the sensor driver
 * writes its data file with the correct name to the correct directory.
 */
struct SensorOutputConfig {
    std::string output_dir;     ///< e.g. "/var/edge-comms/queue/pending"
    std::string file_prefix;    ///< e.g. "run_abc123__camera__1709654400123"
};

// ============================================================================
// Abstract Sensor Interface
// ============================================================================

/**
 * @class ISensor
 * @brief Abstract base interface for all sensors
 *
 * All sensor implementations must inherit from this interface.
 * Enables polymorphism, dependency injection, and mocking.
 */
class ISensor {
public:
    virtual ~ISensor() = default;

    /**
     * @brief Initialize sensor hardware
     * @return Ok if initialized, Err with SensorError otherwise
     */
    virtual navigation::Result<void, navigation::SensorError> initialize() = 0;

    /**
     * @brief Check if sensor is ready for use
     * @return true if sensor can be triggered
     */
    virtual bool isReady() const = 0;

    /**
     * @brief Trigger sensor measurement/capture
     * @return Ok if successful, Err with SensorError otherwise
     */
    virtual navigation::Result<void, navigation::SensorError> trigger() = 0;

    /**
     * @brief Get sensor type identifier
     * @return Sensor type string (e.g., "realsense", "gimbal")
     */
    virtual std::string getType() const = 0;

    /**
     * @brief Get human-readable sensor name
     * @return Sensor name for logging
     */
    virtual std::string getName() const = 0;

    /**
     * @brief Shutdown sensor hardware
     */
    virtual void shutdown() = 0;

    /**
     * @brief Configure output path and naming for next trigger
     * @param config Output directory and file prefix
     *
     * Called by MeasureCommand before each trigger() so the sensor driver
     * writes its data file with the correct name. Default is no-op for
     * sensors that don't produce file output.
     */
    virtual void setOutputConfig(const SensorOutputConfig& config) { (void)config; }

    /**
     * @brief Whether this sensor produces a data file on trigger
     * @return true if trigger() writes a data file, false for positioning-only or stub sensors
     *
     * Used by MeasureCommand to decide whether to write a sidecar .meta.json.
     * Sensors that don't produce data files (gimbal, stubs) return false to
     * prevent orphaned sidecars.
     */
    virtual bool producesDataFile() const { return true; }
};

// ============================================================================
// Sensor Manager - Registry and Dispatcher
// ============================================================================

/**
 * @class SensorManager
 * @brief Manages sensor registration and triggering
 *
 * Central registry for all sensors. Supports:
 * - Dynamic sensor registration
 * - Sensor lookup by type
 * - Batch initialization
 * - Plugin-style architecture
 *
 * Usage:
 * @code
 *   SensorManager manager;
 *   manager.registerSensor("realsense", std::make_unique<RealSenseCamera>());
 *   manager.registerSensor("gimbal", std::make_unique<GimbalSensor>());
 *   manager.initializeAll();
 *
 *   auto result = manager.trigger("realsense");
 *   if (result.isError()) {
 *       // Handle error
 *   }
 * @endcode
 */
class SensorManager {
public:
    /**
     * @brief Register a sensor with the manager
     * @param type Sensor type identifier
     * @param sensor Unique pointer to sensor instance
     */
    void registerSensor(const std::string& type, std::unique_ptr<ISensor> sensor);

    /**
     * @brief Check if sensor type is registered
     * @param type Sensor type identifier
     * @return true if sensor registered
     */
    bool hasSensor(const std::string& type) const;

    /**
     * @brief Get sensor by type
     * @param type Sensor type identifier
     * @return Pointer to sensor, nullptr if not found
     */
    ISensor* getSensor(const std::string& type);

    /**
     * @brief Initialize all registered sensors
     * @return Ok if all initialized successfully
     */
    navigation::Result<void, navigation::SensorError> initializeAll();

    /**
     * @brief Trigger sensor measurement
     * @param type Sensor type identifier
     * @return Ok if successful, Err if sensor not found or trigger failed
     */
    navigation::Result<void, navigation::SensorError> trigger(const std::string& type);

    /**
     * @brief Shutdown all sensors
     */
    void shutdownAll();

    /**
     * @brief Get list of registered sensor types
     * @return Vector of sensor type strings
     */
    std::vector<std::string> getRegisteredTypes() const;

private:
    std::map<std::string, std::unique_ptr<ISensor>> sensors_;
};

// ============================================================================
// Factory Functions for Easy Sensor Creation
// ============================================================================

/**
 * @brief Create default sensor manager with standard sensors
 * @param use_mock If true, use mock sensors for testing
 * @return Sensor manager with all sensors registered
 */
std::unique_ptr<SensorManager> createDefaultSensorManager(bool use_mock = false);

} // namespace sensors

#endif // SENSOR_INTERFACE_HPP
