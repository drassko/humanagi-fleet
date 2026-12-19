/**
 * @file luxonis_camera_sensor.cpp
 * @brief LuxonisCameraSensor implementation (vision_stack HTTP client)
 */

#include "sensors/luxonis_camera_sensor.hpp"
#include "navigation/config.hpp"
#include "navigation/logger.hpp"
#include <nlohmann/json.hpp>
#include <curl/curl.h>
#include <string>
#include <thread>
#include <chrono>

namespace {

// libcurl write callback: append response body to a std::string.
size_t writeToString(char* ptr, size_t size, size_t nmemb, void* userdata) {
    auto* out = static_cast<std::string*>(userdata);
    out->append(ptr, size * nmemb);
    return size * nmemb;
}

// Build the mission-context JSON body shared by /inspection/start and /capture.
nlohmann::json contextToJson(const sensors::LuxonisContext& ctx) {
    nlohmann::json body;
    body["run_id"]     = ctx.run_id;
    body["mission_id"] = ctx.mission_id;
    body["robot_id"]   = ctx.robot_id;
    body["node_id"]    = ctx.node_id;
    // Optional: only sent when known, so vision_stack sidecars never carry a placeholder name.
    if (!ctx.mission_name.empty()) {
        body["mission_name"] = ctx.mission_name;
    }
    // Same rule for the graph identity: vision_stack writes its own sidecars, so
    // anything absent here is simply absent there.
    if (!ctx.map_id.empty()) {
        body["map_id"] = ctx.map_id;
    }
    if (!ctx.graph_id.empty()) {
        body["graph_id"] = ctx.graph_id;
    }
    if (!ctx.node_name.empty()) {
        body["node_name"] = ctx.node_name;
    }
    if (ctx.has_pose) {
        body["pose"] = {
            {"x", ctx.x}, {"y", ctx.y}, {"z", ctx.z},
            {"qx", ctx.qx}, {"qy", ctx.qy}, {"qz", ctx.qz}, {"qw", ctx.qw}
        };
    }
    return body;
}

} // namespace

namespace sensors {

using namespace navigation;

namespace {

// Result of a single POST: transport-level error, HTTP status, and response body.
struct HttpResult {
    CURLcode curl_code = CURLE_OK;
    long http_code = 0;
    std::string body;
};

// Perform a POST to http://{host}:{port}{path}. Empty body_str sends no body.
HttpResult httpPost(const std::string& path, const std::string& body_str) {
    auto& cfg = Config::instance();
    std::string url = "http://" + cfg.getLuxonisHost() + ":" +
                      std::to_string(cfg.getLuxonisPort()) + path;

    HttpResult result;
    CURL* curl = curl_easy_init();
    if (!curl) {
        result.curl_code = CURLE_FAILED_INIT;
        return result;
    }

    struct curl_slist* headers = nullptr;
    headers = curl_slist_append(headers, "Content-Type: application/json");

    curl_easy_setopt(curl, CURLOPT_URL,           url.c_str());
    curl_easy_setopt(curl, CURLOPT_POST,          1L);
    curl_easy_setopt(curl, CURLOPT_POSTFIELDS,    body_str.c_str());
    curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE, static_cast<long>(body_str.size()));
    curl_easy_setopt(curl, CURLOPT_HTTPHEADER,    headers);
    curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, writeToString);
    curl_easy_setopt(curl, CURLOPT_WRITEDATA,     &result.body);
    curl_easy_setopt(curl, CURLOPT_TIMEOUT,
                     static_cast<long>(cfg.getLuxonisRequestTimeoutSec()));

    result.curl_code = curl_easy_perform(curl);
    curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &result.http_code);

    curl_slist_free_all(headers);
    curl_easy_cleanup(curl);
    return result;
}

// Perform a GET to http://{host}:{port}{path} (used for the /status probe).
HttpResult httpGet(const std::string& path) {
    auto& cfg = Config::instance();
    std::string url = "http://" + cfg.getLuxonisHost() + ":" +
                      std::to_string(cfg.getLuxonisPort()) + path;

    HttpResult result;
    CURL* curl = curl_easy_init();
    if (!curl) {
        result.curl_code = CURLE_FAILED_INIT;
        return result;
    }

    curl_easy_setopt(curl, CURLOPT_URL,           url.c_str());
    curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, writeToString);
    curl_easy_setopt(curl, CURLOPT_WRITEDATA,     &result.body);
    curl_easy_setopt(curl, CURLOPT_TIMEOUT,
                     static_cast<long>(cfg.getLuxonisRequestTimeoutSec()));

    result.curl_code = curl_easy_perform(curl);
    curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &result.http_code);

    curl_easy_cleanup(curl);
    return result;
}

} // namespace

LuxonisCameraSensor::LuxonisCameraSensor(const std::string& name)
    : name_(name) {}

Result<void, SensorError> LuxonisCameraSensor::initialize() {
    Logger::info("[LuxonisCameraSensor:{}] Initializing", name_);

    // Optional reachability probe — non-fatal. The vision_stack service runs
    // independently and may not be up yet; mark ready regardless (mirrors realsense).
    auto status = httpGet("/status");
    if (status.curl_code == CURLE_OK && status.http_code == 200) {
        Logger::info("[LuxonisCameraSensor:{}] vision_stack reachable: {}", name_, status.body);
    } else {
        Logger::warn("[LuxonisCameraSensor:{}] vision_stack not reachable yet (non-fatal); "
                     "marking initialized", name_);
    }

    initialized_ = true;
    Logger::info("[LuxonisCameraSensor:{}] Ready", name_);
    return Result<void, SensorError>::Ok();
}

bool LuxonisCameraSensor::isReady() const {
    return initialized_;
}

Result<void, SensorError> LuxonisCameraSensor::trigger() {
    // Work is dispatched through the typed methods (start/stop/capture), like gimbal.
    return Result<void, SensorError>::Err(SensorError::NOT_SUPPORTED,
        "luxonis_camera does not support trigger(); use start/stop/capture actions");
}

Result<void, SensorError> LuxonisCameraSensor::startInspection(const LuxonisContext& ctx) {
    std::string body = contextToJson(ctx).dump();
    Logger::info("[LuxonisCameraSensor:{}] POST /inspection/start (node={})", name_, ctx.node_id);
    auto res = httpPost("/inspection/start", body);

    if (res.curl_code != CURLE_OK) {
        return Result<void, SensorError>::Err(SensorError::CAPTURE_FAILED,
            std::string("start request failed: ") + curl_easy_strerror(res.curl_code));
    }

    if (res.http_code == 200) {
        session_active_ = true;
        Logger::info("[LuxonisCameraSensor:{}] Inspection started", name_);
        return Result<void, SensorError>::Ok();
    }

    // 409 "already inspecting" — reconcile to success (a session is running).
    if (res.http_code == 409) {
        session_active_ = true;
        Logger::warn("[LuxonisCameraSensor:{}] start returned 409 (already inspecting); reconciled", name_);
        return Result<void, SensorError>::Ok();
    }

    return Result<void, SensorError>::Err(SensorError::CAPTURE_FAILED,
        "start failed: HTTP " + std::to_string(res.http_code) + " " + res.body);
}

Result<void, SensorError> LuxonisCameraSensor::stopInspection() {
    Logger::info("[LuxonisCameraSensor:{}] POST /inspection/stop", name_);
    auto res = httpPost("/inspection/stop", "");

    if (res.curl_code != CURLE_OK) {
        return Result<void, SensorError>::Err(SensorError::CAPTURE_FAILED,
            std::string("stop request failed: ") + curl_easy_strerror(res.curl_code));
    }

    // 200 stopped cleanly; 409 "not inspecting" — already idle, idempotent no-op.
    if (res.http_code == 200 || res.http_code == 409) {
        session_active_ = false;
        Logger::info("[LuxonisCameraSensor:{}] Inspection stopped (HTTP {})", name_, res.http_code);
        return Result<void, SensorError>::Ok();
    }

    return Result<void, SensorError>::Err(SensorError::CAPTURE_FAILED,
        "stop failed: HTTP " + std::to_string(res.http_code) + " " + res.body);
}

Result<void, SensorError> LuxonisCameraSensor::capture(
    const LuxonisContext& ctx, std::optional<std::vector<int>> roi) {
    nlohmann::json body = contextToJson(ctx);
    if (roi.has_value()) {
        body["roi"] = roi.value();
    }
    Logger::info("[LuxonisCameraSensor:{}] POST /capture (node={})", name_, ctx.node_id);
    std::this_thread::sleep_for(std::chrono::seconds(1));   // settle before capture
    auto res = httpPost("/capture", body.dump());
    std::this_thread::sleep_for(std::chrono::seconds(1));   // settle after capture

    if (res.curl_code != CURLE_OK) {
        return Result<void, SensorError>::Err(SensorError::CAPTURE_FAILED,
            std::string("capture request failed: ") + curl_easy_strerror(res.curl_code));
    }

    if (res.http_code == 200) {
        Logger::info("[LuxonisCameraSensor:{}] Capture complete", name_);
        return Result<void, SensorError>::Ok();
    }

    return Result<void, SensorError>::Err(SensorError::CAPTURE_FAILED,
        "capture failed: HTTP " + std::to_string(res.http_code) + " " + res.body);
}

void LuxonisCameraSensor::shutdown() {
    Logger::info("[LuxonisCameraSensor:{}] Shutting down", name_);
    // A session left running would keep the vision stack recording into the
    // upload queue after we are gone. Only when one is believed active, so a
    // normal shutdown does not pay for an HTTP round trip.
    if (session_active_) {
        auto stopped = stopInspection();
        if (stopped.isError()) {
            Logger::error("[LuxonisCameraSensor:{}] Could not stop inspection on shutdown: {}",
                name_, stopped.errorMessage());
        }
    }
    initialized_ = false;
}

} // namespace sensors
