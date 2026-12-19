/**
 * @file sensor_manager.cpp
 * @brief SensorManager implementation and factory functions
 */

#include "sensors/sensor_interface.hpp"
#include "sensors/realsense_camera.hpp"
#include "sensors/gimbal_sensor.hpp"
#include "sensors/microphone_sensor.hpp"
#include "sensors/sound_imager_sensor.hpp"
#include "sensors/luxonis_camera_sensor.hpp"
#include "sensors/thermal_camera_sensor.hpp"
#include "sensors/mock_sensor.hpp"
#include "navigation/logger.hpp"
#include "hardware/ptu_driver.hpp"

namespace sensors {

using namespace navigation;

// ============================================================================
// SensorManager Implementation
// ============================================================================

void SensorManager::registerSensor(const std::string& type,
                                   std::unique_ptr<ISensor> sensor) {
    Logger::info("[SensorManager] Registering sensor: type={}, name={}",
                type, sensor->getName());
    sensors_[type] = std::move(sensor);
}

bool SensorManager::hasSensor(const std::string& type) const {
    return sensors_.find(type) != sensors_.end();
}

ISensor* SensorManager::getSensor(const std::string& type) {
    auto it = sensors_.find(type);
    return (it != sensors_.end()) ? it->second.get() : nullptr;
}

Result<void, SensorError> SensorManager::initializeAll() {
    Logger::info("[SensorManager] Initializing all sensors...");

    int failed = 0;
    for (auto& [type, sensor] : sensors_) {
        auto result = sensor->initialize();
        if (result.isError()) {
            Logger::error("[SensorManager] Failed to initialize sensor '{}': {} (continuing)",
                         type, result.errorMessage());
            failed++;
        }
    }

    if (failed > 0) {
        Logger::warn("[SensorManager] {}/{} sensors failed to initialize; they will fail at trigger time",
                     failed, sensors_.size());
    } else {
        Logger::info("[SensorManager] All sensors initialized successfully");
    }
    return Result<void, SensorError>::Ok();
}

Result<void, SensorError> SensorManager::trigger(const std::string& type) {
    auto* sensor = getSensor(type);
    if (!sensor) {
        return Result<void, SensorError>::Err(SensorError::NOT_REGISTERED,
            fmt::format("Sensor type '{}' not registered", type));
    }

    if (!sensor->isReady()) {
        return Result<void, SensorError>::Err(SensorError::NOT_INITIALIZED,
            fmt::format("Sensor '{}' not ready", type));
    }

    return sensor->trigger();
}

void SensorManager::shutdownAll() {
    Logger::info("[SensorManager] Shutting down all sensors...");

    for (auto& [type, sensor] : sensors_) {
        sensor->shutdown();
    }

    Logger::info("[SensorManager] All sensors shut down");
}

std::vector<std::string> SensorManager::getRegisteredTypes() const {
    std::vector<std::string> types;
    types.reserve(sensors_.size());
    for (const auto& [type, _] : sensors_) {
        types.push_back(type);
    }
    return types;
}

// ============================================================================
// Factory Functions
// ============================================================================

std::unique_ptr<SensorManager> createDefaultSensorManager(bool use_mock) {
    auto manager = std::make_unique<SensorManager>();

    if (use_mock) {
        // Create mock sensors for testing
        manager->registerSensor("realsense", std::make_unique<MockSensor>("realsense"));
        manager->registerSensor("gimbal", std::make_unique<MockSensor>("gimbal"));
        manager->registerSensor("microphone", std::make_unique<MockSensor>("microphone"));
        manager->registerSensor("sound_imager", std::make_unique<MockSensor>("sound_imager"));
        manager->registerSensor("luxonis_camera", std::make_unique<MockSensor>("luxonis_camera"));
        manager->registerSensor("thermal_camera", std::make_unique<MockSensor>("thermal_camera"));
    } else {
        // Create real sensors
        manager->registerSensor("realsense", std::make_unique<RealSenseCamera>());
        manager->registerSensor("gimbal", std::make_unique<GimbalSensor>());
        manager->registerSensor("microphone", std::make_unique<MicrophoneSensor>());
        manager->registerSensor("sound_imager", std::make_unique<SoundImagerSensor>());
        manager->registerSensor("luxonis_camera", std::make_unique<LuxonisCameraSensor>());
        manager->registerSensor("thermal_camera", std::make_unique<ThermalCameraSensor>());
    }

    return manager;
}

} // namespace sensors
