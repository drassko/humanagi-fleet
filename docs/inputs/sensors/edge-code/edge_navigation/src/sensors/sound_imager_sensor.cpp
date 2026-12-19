/**
 * @file sound_imager_sensor.cpp
 * @brief SoundImagerSensor implementation
 */

#include "sensors/sound_imager_sensor.hpp"
#include "navigation/config.hpp"
#include "navigation/logger.hpp"
#include <nlohmann/json.hpp>
#include <curl/curl.h>
#include <cstdio>
#include <string>

namespace {

std::string base64_encode(const std::string& input) {
    static const char table[] =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    out.reserve(((input.size() + 2) / 3) * 4);
    int val = 0, valb = -6;
    for (unsigned char c : input) {
        val = (val << 8) + c;
        valb += 8;
        while (valb >= 0) {
            out.push_back(table[(val >> valb) & 0x3F]);
            valb -= 6;
        }
    }
    if (valb > -6) out.push_back(table[((val << 8) >> (valb + 8)) & 0x3F]);
    while (out.size() % 4) out.push_back('=');
    return out;
}

} // namespace

namespace sensors {

using namespace navigation;

SoundImagerSensor::SoundImagerSensor(const std::string& name)
    : name_(name) {}

Result<void, SensorError> SoundImagerSensor::initialize() {
    Logger::info("[SoundImagerSensor:{}] Initializing", name_);
    initialized_ = true;
    Logger::info("[SoundImagerSensor:{}] Ready", name_);
    return Result<void, SensorError>::Ok();
}

bool SoundImagerSensor::isReady() const {
    return initialized_;
}

void SoundImagerSensor::setOutputConfig(const SensorOutputConfig& config) {
    output_config_ = config;
}

Result<void, SensorError> SoundImagerSensor::trigger() {
    if (!isReady()) {
        return Result<void, SensorError>::Err(SensorError::NOT_INITIALIZED,
            "Sound imager not initialized");
    }

    if (output_config_.file_prefix.empty()) {
        return Result<void, SensorError>::Err(SensorError::CAPTURE_FAILED,
            "No file prefix set - call setOutputConfig() before trigger()");
    }

    auto& cfg = Config::instance();

    std::string url = "http://" + cfg.getSoundImagerSerialNumber() + ".local:" +
                      std::to_string(cfg.getSoundImagerPort()) + "/LeakDetection";
    std::string sorx_path = output_config_.output_dir + "/" +
                            output_config_.file_prefix + ".sorx";

    // Build POST body
    nlohmann::json body;
    body["unitSystem"]            = cfg.getSoundImagerUnitSystem();
    body["gasCost"]               = cfg.getSoundImagerGasCost();
    body["electricityCost"]       = cfg.getSoundImagerElectricityCost();
    body["powerRatio"]            = cfg.getSoundImagerPowerRatio();
    body["operatingHoursPerYear"] = cfg.getSoundImagerOperatingHoursPerYear();
    // Send only the timestamp portion as the device-side filename hint.
    // The device has a short filename limit; we ignore Content-Disposition anyway
    // and write the response body directly to sorx_path.
    auto sep = output_config_.file_prefix.rfind("__");
    body["fileName"] = (sep != std::string::npos)
        ? output_config_.file_prefix.substr(sep + 2)
        : output_config_.file_prefix;
    std::string body_str = body.dump();

    // Open output file — curl writes the response body (the .sorx) directly here
    FILE* fp = fopen(sorx_path.c_str(), "wb");
    if (!fp) {
        return Result<void, SensorError>::Err(SensorError::CAPTURE_FAILED,
            "Failed to open output file: " + sorx_path);
    }

    // Build Authorization header manually — proactive Basic auth, no challenge-response.
    // Avoids relying on libcurl's auth negotiation, which requires curl_global_init
    // to have been called (and even then behaves inconsistently in multi-threaded context).
    std::string credentials = cfg.getSoundImagerUsername() + ":" + cfg.getSoundImagerPassword();
    std::string auth_header = "Authorization: Basic " + base64_encode(credentials);

    CURL* curl = curl_easy_init();
    if (!curl) {
        fclose(fp);
        return Result<void, SensorError>::Err(SensorError::CAPTURE_FAILED,
            "curl_easy_init() failed");
    }

    struct curl_slist* headers = nullptr;
    headers = curl_slist_append(headers, "Content-Type: application/json");
    headers = curl_slist_append(headers, auth_header.c_str());

    curl_easy_setopt(curl, CURLOPT_URL,           url.c_str());
    curl_easy_setopt(curl, CURLOPT_POST,          1L);
    curl_easy_setopt(curl, CURLOPT_POSTFIELDS,    body_str.c_str());
    curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE, static_cast<long>(body_str.size()));
    curl_easy_setopt(curl, CURLOPT_HTTPHEADER,    headers);
    curl_easy_setopt(curl, CURLOPT_WRITEDATA,     fp);
    curl_easy_setopt(curl, CURLOPT_TIMEOUT,       static_cast<long>(cfg.getSoundImagerCaptureTimeoutSec()));

    Logger::info("[SoundImagerSensor:{}] POST {} → {}", name_, url, sorx_path);
    CURLcode res = curl_easy_perform(curl);

    // Read before cleanup — handle is invalid after curl_easy_cleanup
    long http_code = 0;
    curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &http_code);
    long file_size = ftell(fp);

    curl_slist_free_all(headers);
    curl_easy_cleanup(curl);
    fclose(fp);

    if (res != CURLE_OK || http_code >= 400) {
        std::remove(sorx_path.c_str());
        std::string err_msg = (res != CURLE_OK)
            ? curl_easy_strerror(res)
            : "server returned HTTP " + std::to_string(http_code);
        return Result<void, SensorError>::Err(SensorError::CAPTURE_FAILED,
            "HTTP request failed: " + err_msg);
    }

    if (file_size <= 0) {
        std::remove(sorx_path.c_str());
        return Result<void, SensorError>::Err(SensorError::CAPTURE_FAILED,
            "Device returned empty response (HTTP " + std::to_string(http_code) + ")");
    }

    Logger::info("[SoundImagerSensor:{}] Capture complete: {} ({} bytes)", name_, sorx_path, file_size);
    return Result<void, SensorError>::Ok();
}

void SoundImagerSensor::shutdown() {
    Logger::info("[SoundImagerSensor:{}] Shutting down", name_);
    initialized_ = false;
}

} // namespace sensors
