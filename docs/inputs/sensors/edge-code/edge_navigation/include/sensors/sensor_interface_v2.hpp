/**
 * @file sensor_interface_v2.hpp
 * @brief Umbrella header - includes all sensor types for backward compatibility
 *
 * New code should include only what it needs:
 * - sensors/sensor_interface.hpp  (ISensor, SensorManager, SensorOutputConfig)
 * - sensors/realsense_camera.hpp  (RealSenseCamera)
 * - sensors/gimbal_sensor.hpp     (GimbalSensor, GimbalPose)
 * - sensors/microphone_sensor.hpp (MicrophoneSensor, MicrophoneParams)
 * - sensors/sound_imager_sensor.hpp (SoundImagerSensor)
 * - sensors/mock_sensor.hpp       (MockSensor)
 */

#ifndef SENSOR_INTERFACE_V2_HPP
#define SENSOR_INTERFACE_V2_HPP

#include "sensors/sensor_interface.hpp"
#include "sensors/realsense_camera.hpp"
#include "sensors/gimbal_sensor.hpp"
#include "sensors/microphone_sensor.hpp"
#include "sensors/sound_imager_sensor.hpp"
#include "sensors/mock_sensor.hpp"

#endif // SENSOR_INTERFACE_V2_HPP
