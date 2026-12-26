#include <unitree/robot/client/client.hpp>
#include <unitree/robot/channel/channel_subscriber.hpp>
#include <unitree/idl/ros2/String_.hpp>
#include <unitree/idl/go2/WirelessController_.hpp>
#include <unitree/common/thread/thread.hpp>
#include <nlohmann/json.hpp>
#include <graph/graph_identity.hpp>
#include <graph/graph_node.hpp>
#include <graph/map_registry.hpp>
#include "advanced_gamepad.hpp"
#include "tool_protocol.hpp"
#include <core/atomic_write.hpp>
#include <termio.h>
#include <string>
#include <iostream>
#include <fstream>
#include <vector>
#include <algorithm>
#include <mutex>
#include <condition_variable>
#include <thread>
#include <chrono>
#include <unistd.h>
#include <sys/stat.h>
#include <filesystem>
#include <atomic>
#include <memory>

#define SlamInfoTopic    "rt/slam_info"
#define SlamKeyInfoTopic "rt/slam_key_info"
#define TOPIC_JOYSTICK   "rt/wirelesscontroller"

using namespace unitree::robot;
using namespace unitree::common;
using navigation::GraphIdentity;
using navigation::GraphNode;

namespace unitree::robot::slam
{
    const std::string SLAM_SERVICE_NAME = "slam_operate";
    const std::string SLAM_API_VERSION  = "1.0.0.1";

    const int32_t ROBOT_API_ID_STOP_NODE          = 1901;
    const int32_t ROBOT_API_ID_START_RELOCATION_PL = 1804;

    // SDK client-side timeout code for Call() (UT_ROBOT_ERR_CLIENT_API_TIMEOUT).
    // Relocation (1804) is long-running, so a timeout here does NOT mean failure -
    // the SLAM node keeps working and starts publishing live poses on rt/slam_info.
    const int32_t SLAM_API_TIMEOUT_CODE = 3104;

    // How long relocate() waits for the first valid pose on rt/slam_info after the
    // relocation command is issued. A live pose is what confirms relocation succeeded
    // (relocation does NOT emit a task_result on rt/slam_key_info - that is only for
    // navigation arrival), matching the stock Unitree SLAM demo behaviour.
    const int RELOCATION_CONFIRM_TIMEOUT_SEC = 30;

    class SlamPoseCapture : public Client
    {
    private:
        // SLAM DDS subscribers
        ChannelSubscriberPtr<std_msgs::msg::dds_::String_> subSlamInfo;
        ChannelSubscriberPtr<std_msgs::msg::dds_::String_> subSlamKeyInfo;

        // Wireless controller
        ChannelSubscriberPtr<unitree_go::msg::dds_::WirelessController_> subController_;
        unitree_go::msg::dds_::WirelessController_ controllerMsg_;
        Gamepad gamepad_;
        ThreadPtr controllerThread_;

        // State
        GraphNode currentPose;
        std::chrono::steady_clock::time_point currentPoseTime_{};   // guarded by poseMutex_
        std::vector<GraphNode> capturedNodes;
        std::string mapFilePath;
        std::string posesFilePath;
        std::atomic<bool> relocatedSuccessfully_{false};   // read by the controller thread
        int nextId = 0;

        // --json mode (tool_protocol.hpp): null in terminal mode
        tools::protocol::EventWriter* events_ = nullptr;
        tools::protocol::CommandQueue* commands_ = nullptr;   // gamepad presses go here in --json
        std::thread poseThread_;
        std::atomic<bool> poseThreadRunning_{false};
        bool saved_ = false;

        void emit(const std::string& event, nlohmann::json fields = nlohmann::json::object())
        {
            if (events_) events_->emit(event, std::move(fields));
        }
        static nlohmann::json poseJson(const GraphNode& n)
        {
            return {{"x", n.x}, {"y", n.y}, {"z", n.z},
                    {"qx", n.q_x}, {"qy", n.q_y}, {"qz", n.q_z}, {"qw", n.q_w}};
        }
        void startPoseThread();
        void stopPoseThread();

        // The pose file exactly as it was parsed, kept so saveGraph() can write the
        // graph back without destroying the sibling keys it does not understand.
        // Rebuilding the document from scratch used to drop them on every run.
        nlohmann::json graphDoc_ = nlohmann::json::object();

        // Identity header of the loaded graph. Only next_node_id is maintained here
        // today; the rest round-trips untouched.
        GraphIdentity identity_;

        // Optional node id to use as the relocation initial guess. -1 means use the
        // origin (0,0,0 / identity quaternion), preserving the original behaviour.
        // When set, relocate() looks the node up in the loaded graph and uses its pose
        // as the guess - useful when the robot is physically standing at that node
        // rather than at the map origin.
        int relocateFromId_ = -1;
        std::string registryDir_;  ///< NX directory holding maps.json

        // Relocation confirmation: set true by slamInfoHandler when a valid live pose
        // arrives on rt/slam_info. relocate() resets it, issues the command, then waits
        // for the first fresh pose to treat relocation as successful.
        bool poseReceived_ = false;                 // guarded by relocationMutex_
        std::mutex relocationMutex_;
        std::condition_variable relocationCv_;

        // Mutexes
        std::mutex controllerMsgMutex_; // protects controllerMsg_
        std::mutex captureMutex_;       // serialises relocate/capture from both input paths
        std::mutex poseMutex_;          // protects currentPose

        void slamInfoHandler(const void *message);
        void slamKeyInfoHandler(const void *message);
        void controllerHandler(const void *message);
        void controllerStep();
        std::string getLineInput();
        void resolveIdentity();

    public:
        SlamPoseCapture(const std::string& mapPath, const std::string& graphPath,
                        const std::string& registryDir);
        ~SlamPoseCapture();

        void Init();
        void setRelocateFromId(int nodeId) { relocateFromId_ = nodeId; }
        void startControllerInput();
        bool relocate();
        void captureNode(bool promptName = true, const std::string& name = "",
                         const std::string& source = "web");

        /// --json: report events here; gamepad presses go into the queue
        void setJsonMode(tools::protocol::EventWriter* events, tools::protocol::CommandQueue* commands)
        {
            events_ = events;
            commands_ = commands;
        }
        /// --json: run the commands from the queue until finish or EOF
        void runCommandLoop(tools::protocol::CommandQueue& queue);
        /// The fields of the "ready" event
        nlohmann::json readyInfo() const;
        /// The fields of the final "done" event
        nlohmann::json summary() const { return {{"saved", saved_}, {"count", capturedNodes.size()}}; }
        void saveGraph();
        void loadGraph();
        void stopSlam();
        void waitForUserInput();
        unsigned char getKeyInput();
    };

    SlamPoseCapture::SlamPoseCapture(const std::string& mapPath, const std::string& graphPath,
                                     const std::string& registryDir)
        : Client(SLAM_SERVICE_NAME, false), registryDir_(registryDir)
    {
        mapFilePath   = mapPath;
        posesFilePath = graphPath;

        std::filesystem::path graphFilePath(posesFilePath);
        std::filesystem::path graphDir = graphFilePath.parent_path();

        try {
            if (!std::filesystem::exists(graphDir)) {
                std::filesystem::create_directories(graphDir);
                std::cout << "Created directory: " << graphDir << std::endl;
            }
        } catch (const std::filesystem::filesystem_error& ex) {
            std::cout << "Warning: Could not create directory " << graphDir << ": " << ex.what() << std::endl;
        }

        subSlamInfo = ChannelSubscriberPtr<std_msgs::msg::dds_::String_>(
            new ChannelSubscriber<std_msgs::msg::dds_::String_>(SlamInfoTopic));
        subSlamInfo->InitChannel(
            std::bind(&SlamPoseCapture::slamInfoHandler, this, std::placeholders::_1), 1);

        subSlamKeyInfo = ChannelSubscriberPtr<std_msgs::msg::dds_::String_>(
            new ChannelSubscriber<std_msgs::msg::dds_::String_>(SlamKeyInfoTopic));
        subSlamKeyInfo->InitChannel(
            std::bind(&SlamPoseCapture::slamKeyInfoHandler, this, std::placeholders::_1), 1);

        loadGraph();
        resolveIdentity();

        std::cout << "=============== Unitree SLAM Graph Builder ==================" << std::endl;
        std::cout << "\033[33mMap file (PC2): " << mapFilePath << "\033[0m" << std::endl;
        std::cout << "Graph will be saved to (local): " << posesFilePath << std::endl;
        std::cout << "Loaded " << capturedNodes.size() << " existing nodes" << std::endl;
        std::cout << "Graph: " << identity_.graph_name << " (" << identity_.graph_id << ")" << std::endl;
        std::cout << "Map:   " << identity_.map_name << " (" << identity_.map_id << ")" << std::endl;
        std::cout << "=============================================================" << std::endl;
        std::cout << "Press ENTER to attempt relocation..." << std::endl;
        std::cout << "Press 'q' to quit..." << std::endl;
        std::cout << "=============================================================" << std::endl;
    }

    SlamPoseCapture::~SlamPoseCapture()
    {
        stopPoseThread();
        stopSlam();
    }

    void SlamPoseCapture::Init()
    {
        SetApiVersion(SLAM_API_VERSION);

        UT_ROBOT_CLIENT_REG_API_NO_PROI(ROBOT_API_ID_STOP_NODE);
        UT_ROBOT_CLIENT_REG_API_NO_PROI(ROBOT_API_ID_START_RELOCATION_PL);
    }

    void SlamPoseCapture::startControllerInput()
    {
        subController_ = ChannelSubscriberPtr<unitree_go::msg::dds_::WirelessController_>(
            new ChannelSubscriber<unitree_go::msg::dds_::WirelessController_>(TOPIC_JOYSTICK));
        subController_->InitChannel(
            std::bind(&SlamPoseCapture::controllerHandler, this, std::placeholders::_1), 1);

        controllerThread_ = CreateRecurrentThreadEx(
            "controller", UT_CPU_ID_NONE, 40000, &SlamPoseCapture::controllerStep, this);

        std::cout << "Wireless controller active. A = relocate/capture node, B = save and exit." << std::endl;
    }

    void SlamPoseCapture::controllerHandler(const void *message)
    {
        std::lock_guard<std::mutex> lock(controllerMsgMutex_);
        controllerMsg_ = *(unitree_go::msg::dds_::WirelessController_*)message;
    }

    void SlamPoseCapture::controllerStep()
    {
        {
            std::lock_guard<std::mutex> lock(controllerMsgMutex_);
            gamepad_.Update(controllerMsg_);
        }

        if (commands_) {
            // --json: the main loop executes everything, in order with the web's commands
            if (gamepad_.A.on_press) {
                commands_->push({relocatedSuccessfully_ ? "capture" : "relocate", "", "gamepad"});
            }
            if (gamepad_.B.on_press) {
                commands_->push({"finish", "", "gamepad"});
            }
            return;
        }

        if (gamepad_.A.on_press) {
            std::lock_guard<std::mutex> lock(captureMutex_);
            if (!relocatedSuccessfully_) {
                if (relocate()) {
                    relocatedSuccessfully_ = true;
                    std::cout << "\n[Controller] \033[32mRelocation complete! Press A to capture nodes.\033[0m" << std::endl;
                } else {
                    std::cout << "\n[Controller] \033[31mRelocation failed. Press A to retry.\033[0m" << std::endl;
                }
            } else {
                captureNode(false);
                std::cout << "Total nodes: " << capturedNodes.size() << std::endl;
                std::cout << "Move robot to next position, then press A or ENTER to capture, B or 'q' to save and exit." << std::endl;
            }
        }

        if (gamepad_.B.on_press) {
            std::cout << "\n[Controller] B pressed — saving and exiting..." << std::endl;
            std::lock_guard<std::mutex> lock(captureMutex_);
            if (!capturedNodes.empty()) {
                saveGraph();
            }
            // exit() does not unwind main's stack, so ~SlamPoseCapture never runs: send
            // 1901 (stop mapping, relocation and navigation) here, or PC2 stays relocated
            stopSlam();
            exit(0);
        }
    }

    void SlamPoseCapture::slamInfoHandler(const void *message)
    {
        std_msgs::msg::dds_::String_ currentMsg = *(std_msgs::msg::dds_::String_*)message;
        nlohmann::json jsonData = nlohmann::json::parse(currentMsg.data());

        if (jsonData["errorCode"] != 0) {
            std::cout << "\033[33m" << jsonData["info"] << "\033[0m" << std::endl;
            if (jsonData["info"].is_string()) {
                emit("warning", {{"message", jsonData["info"].get<std::string>()}});
            }
            return;
        }

        if (jsonData["type"] == "pos_info") {
            {
                std::lock_guard<std::mutex> lock(poseMutex_);
                currentPose.x   = jsonData["data"]["currentPose"]["x"];
                currentPose.y   = jsonData["data"]["currentPose"]["y"];
                currentPose.z   = jsonData["data"]["currentPose"]["z"];
                currentPose.q_x = jsonData["data"]["currentPose"]["q_x"];
                currentPose.q_y = jsonData["data"]["currentPose"]["q_y"];
                currentPose.q_z = jsonData["data"]["currentPose"]["q_z"];
                currentPose.q_w = jsonData["data"]["currentPose"]["q_w"];
                currentPoseTime_ = std::chrono::steady_clock::now();
            }

            // A live pose is our relocation-success signal. Wake any relocate() waiter.
            {
                std::lock_guard<std::mutex> lock(relocationMutex_);
                poseReceived_ = true;
            }
            relocationCv_.notify_one();
        }
    }

    void SlamPoseCapture::slamKeyInfoHandler(const void *message)
    {
        std_msgs::msg::dds_::String_ currentMsg = *(std_msgs::msg::dds_::String_*)message;

        std::cout << "Received key info: " << currentMsg.data() << std::endl;

        nlohmann::json jsonData = nlohmann::json::parse(currentMsg.data());

        // NOTE: rt/slam_key_info task_result events are for navigation arrival, NOT
        // relocation. Relocation success is confirmed via a live pose on rt/slam_info
        // (see slamInfoHandler / relocate()). This handler only logs for visibility.
        if (jsonData["errorCode"] != 0) {
            std::cout << "\033[33m" << jsonData["info"] << "\033[0m" << std::endl;
            return;
        }
    }

    bool SlamPoseCapture::relocate()
    {
        // The map lives on PC2 (A2-W), so it is not checked locally: 1804 (start
        // relocation) reports a missing map itself, with a non-zero code printed below.

        // Determine the initial guess. Default is the origin (a default-constructed
        // GraphNode is 0,0,0 with identity quaternion). If a node id was requested,
        // look it up in the loaded graph and use its pose instead. The SLAM relocation
        // API accepts any pose as a guess, as long as it is close to where the robot
        // physically is - so this must only be used when the robot is standing at that
        // node's location.
        GraphNode guess;
        if (relocateFromId_ >= 0) {
            auto it = std::find_if(capturedNodes.begin(), capturedNodes.end(),
                                   [this](const GraphNode& n) { return n.id == relocateFromId_; });
            if (it != capturedNodes.end()) {
                guess = *it;
                std::cout << "\033[33mUsing node " << guess.id << " (\"" << guess.name
                          << "\") as relocation initial guess: (" << guess.x << ", "
                          << guess.y << ", " << guess.z << ")\033[0m" << std::endl;
            } else {
                std::cout << "\033[31mWarning: node " << relocateFromId_
                          << " not found in graph; falling back to origin (0,0,0).\033[0m" << std::endl;
            }
        }

        nlohmann::json params;
        params["data"]["x"]       = guess.x;
        params["data"]["y"]       = guess.y;
        params["data"]["z"]       = guess.z;
        params["data"]["q_x"]     = guess.q_x;
        params["data"]["q_y"]     = guess.q_y;
        params["data"]["q_z"]     = guess.q_z;
        params["data"]["q_w"]     = guess.q_w;
        params["data"]["address"] = mapFilePath;

        std::string parameter = params.dump();
        std::string data;

        emit("relocating", {{"guess", poseJson(guess)},
                            {"from_node", relocateFromId_ >= 0 && guess.id == relocateFromId_
                                              ? nlohmann::json(relocateFromId_) : nlohmann::json()}});
        std::cout << "\033[33mAttempting relocation with map: " << mapFilePath << "\033[0m" << std::endl;
        std::cout << "Parameter: " << parameter << std::endl;

        // Reset the pose-received flag so we only accept a pose that arrives AFTER the
        // relocation command is issued (not a stale one from a prior attempt).
        {
            std::lock_guard<std::mutex> lock(relocationMutex_);
            poseReceived_ = false;
        }

        int32_t statusCode = Call(ROBOT_API_ID_START_RELOCATION_PL, parameter, data);
        std::cout << "Status code: " << statusCode << std::endl;
        std::cout << "Response data: " << data << std::endl;

        // The relocation API return code is NOT a reliable success signal: relocation is
        // long-running, so the SDK client Call() often returns 3104 (API timeout) while the
        // SLAM node keeps working (just like the stock Unitree demo, which ignores the code
        // entirely). Success is confirmed by the SLAM node publishing a live pose, so we do
        // not fail on 3104 - we wait for that pose below.
        if (statusCode == 0) {
            std::cout << "Relocation command accepted, waiting for live pose..." << std::endl;
        } else if (statusCode == SLAM_API_TIMEOUT_CODE) {
            std::cout << "\033[33mRelocation API timed out (3104); relocation may still be "
                         "in progress. Waiting for live pose...\033[0m" << std::endl;
        } else {
            std::cout << "\033[33mRelocation API returned status " << statusCode
                      << "; waiting for live pose anyway...\033[0m" << std::endl;
        }

        // Relocation succeeds once the SLAM node starts publishing poses on rt/slam_info.
        std::unique_lock<std::mutex> lock(relocationMutex_);
        bool gotPose = relocationCv_.wait_for(
            lock, std::chrono::seconds(RELOCATION_CONFIRM_TIMEOUT_SEC),
            [this] { return poseReceived_; });

        if (!gotPose) {
            std::cout << "\033[31mNo live pose received within "
                      << RELOCATION_CONFIRM_TIMEOUT_SEC << "s. Relocation failed.\033[0m" << std::endl;
            emit("relocation_failed", {{"message", "No live pose within " +
                                                   std::to_string(RELOCATION_CONFIRM_TIMEOUT_SEC) +
                                                   " s (1804 returned " + std::to_string(statusCode) +
                                                   "). Check the robot stands at the guess, then retry"}});
            return false;
        }
        lock.unlock();

        std::cout << "\033[32mLive pose received - relocation successful!\033[0m" << std::endl;
        GraphNode now;
        {
            std::lock_guard<std::mutex> poseLock(poseMutex_);
            now = currentPose;
        }
        emit("relocated", {{"pose", poseJson(now)}});
        return true;
    }

    std::string SlamPoseCapture::getLineInput()
    {
        termios tms_old, tms_new;
        tcgetattr(0, &tms_old);
        tms_new = tms_old;
        tms_new.c_lflag |= (ICANON | ECHO);
        tcsetattr(0, TCSANOW, &tms_new);

        std::string line;
        std::getline(std::cin, line);

        tcsetattr(0, TCSANOW, &tms_old);
        return line;
    }

    void SlamPoseCapture::captureNode(bool promptName, const std::string& name,
                                      const std::string& source)
    {
        GraphNode node;
        node.id = nextId++;

        {
            std::lock_guard<std::mutex> lock(poseMutex_);
            node.x   = currentPose.x;
            node.y   = currentPose.y;
            node.z   = currentPose.z;
            node.q_x = currentPose.q_x;
            node.q_y = currentPose.q_y;
            node.q_z = currentPose.q_z;
            node.q_w = currentPose.q_w;
        }

        if (promptName) {
            std::cout << "\nEnter node name (or press ENTER to leave empty): ";
            node.name = getLineInput();
        } else {
            node.name = name;
        }

        capturedNodes.push_back(node);
        std::cout << "\033[32mNode " << node.id << " captured:\033[0m" << std::endl;
        node.printInfo();
        emit("node_captured", {{"id", node.id}, {"name", node.name}, {"pose", poseJson(node)},
                               {"total", capturedNodes.size()}, {"source", source}});
    }

    void SlamPoseCapture::saveGraph()
    {
        if (capturedNodes.empty()) {
            std::cout << "No nodes to save." << std::endl;
            return;
        }

        // Write back into the document we parsed, never a fresh one: the pose file
        // is shared with the web app and the platform, and its sibling keys carry
        // ids that must survive every save.
        graphDoc_["graph"] = nlohmann::json::array();
        for (const auto& node : capturedNodes) {
            graphDoc_["graph"].push_back(node.toJson());
        }

        // Persist the counter so a later run cannot hand out an id again after the
        // highest-numbered node is deleted in the web editor.
        identity_.next_node_id = nextId;
        navigation::applyIdentity(graphDoc_, identity_);

        // Atomic (temp + fsync + rename): the pose file is read by the web app and the
        // platform, and a torn write would lose every node in it
        auto written = ::core::writeFileAtomic(posesFilePath, graphDoc_.dump(4));
        if (written.isOk()) {
            saved_ = true;
            std::cout << "\033[32m" << capturedNodes.size() << " nodes saved to: " << posesFilePath << "\033[0m" << std::endl;
            emit("saved", {{"path", posesFilePath}, {"count", capturedNodes.size()}});
        } else {
            std::cout << "\033[31mError: Could not write " << posesFilePath << ": "
                      << written.errorMessage() << "\033[0m" << std::endl;
            emit("save_failed", {{"path", posesFilePath}, {"message", written.errorMessage()}});
        }
    }

    /**
     * @brief Fill in any identity the graph file does not already carry
     *
     * Ids are minted once and never regenerated: an id that changed between two
     * runs would split one physical place into two on the platform, and neither
     * side can detect it afterwards. Everything here is therefore guarded on the
     * value being absent, and nothing is written to disk until saveGraph().
     */
    void SlamPoseCapture::resolveIdentity()
    {
        if (identity_.graph_id.empty()) {
            identity_.graph_id = ::core::uuid::generate();
        }

        if (identity_.graph_name.empty()) {
            identity_.graph_name = std::filesystem::path(posesFilePath).stem().string();
        }

        // The map lives on PC2 (A2-W); the registry that identifies it lives on the NX,
        // keyed by the .pcd file name.
        const std::filesystem::path mapPath(mapFilePath);
        const auto map = navigation::map_registry::resolveMapIdentity(
            registryDir_, mapPath.filename().string(), identity_);

        identity_.map_id = map.map_id;
        identity_.map_name = map.map_name;
    }

    void SlamPoseCapture::loadGraph()
    {
        if (!std::filesystem::exists(posesFilePath)) {
            return;
        }

        std::ifstream file(posesFilePath);
        if (!file.is_open()) {
            std::cout << "\033[33mWarning: Could not open existing graph file\033[0m" << std::endl;
            return;
        }

        try {
            nlohmann::json j;
            file >> j;
            file.close();

            if (!j.is_object()) {
                std::cout << "\033[33mWarning: Existing graph file is not a JSON object\033[0m" << std::endl;
                return;
            }

            // Keep the whole document, not just the nodes - saveGraph() writes back
            // into this so unknown sibling keys are preserved.
            graphDoc_ = j;
            navigation::readIdentity(graphDoc_, identity_);

            int maxExistingId = -1;
            if (j.contains("graph") && j["graph"].is_array()) {
                for (const auto& nodeJson : j["graph"]) {
                    GraphNode node;
                    node.fromJson(nodeJson);
                    capturedNodes.push_back(node);

                    if (node.id > maxExistingId) {
                        maxExistingId = node.id;
                    }
                }
            }

            // Never rewind: a deleted top node lowers maxExistingId, but the
            // persisted counter holds, so its id is not reissued for a different
            // physical place.
            nextId = navigation::seedNextNodeId(identity_, maxExistingId);
            if (identity_.next_node_id >= 0 && identity_.next_node_id != maxExistingId + 1) {
                std::cout << "\033[33mNode ids: next=" << nextId
                          << " (highest in file: " << maxExistingId << ")\033[0m" << std::endl;
            }
        } catch (const std::exception& e) {
            std::cout << "\033[33mWarning: Could not parse existing graph file: " << e.what() << "\033[0m" << std::endl;
        }
    }

    void SlamPoseCapture::stopSlam()
    {
        std::string parameter, data;
        parameter = R"({"data": {}})";
        int32_t statusCode = Call(ROBOT_API_ID_STOP_NODE, parameter, data);

        if (statusCode != 0) {
            std::cout << "\033[33mWarning: SLAM stop returned status code: " << statusCode << "\033[0m" << std::endl;
        }
    }

    void SlamPoseCapture::startPoseThread()
    {
        if (!events_ || poseThreadRunning_.exchange(true)) return;
        poseThread_ = std::thread([this] {
            while (poseThreadRunning_.load()) {
                GraphNode p;
                std::chrono::steady_clock::time_point at;
                {
                    std::lock_guard<std::mutex> lock(poseMutex_);
                    p = currentPose;
                    at = currentPoseTime_;
                }
                const auto age = std::chrono::duration_cast<std::chrono::milliseconds>(
                    std::chrono::steady_clock::now() - at).count();
                emit("pose", {{"pose", poseJson(p)}, {"age_ms", age}});
                std::this_thread::sleep_for(std::chrono::milliseconds(500));
            }
        });
    }

    void SlamPoseCapture::stopPoseThread()
    {
        poseThreadRunning_.store(false);
        if (poseThread_.joinable()) poseThread_.join();
    }

    nlohmann::json SlamPoseCapture::readyInfo() const
    {
        return {{"protocol", tools::protocol::PROTOCOL_VERSION}, {"tool", "pose"},
                {"map", mapFilePath}, {"graph_file", posesFilePath},
                {"nodes_loaded", capturedNodes.size()}, {"next_id", nextId},
                {"graph_id", identity_.graph_id}, {"graph_name", identity_.graph_name},
                {"map_id", identity_.map_id}, {"map_name", identity_.map_name},
                {"relocate_from", relocateFromId_ >= 0 ? nlohmann::json(relocateFromId_)
                                                       : nlohmann::json()}};
    }

    void SlamPoseCapture::runCommandLoop(tools::protocol::CommandQueue& queue)
    {
        while (true) {
            const tools::protocol::Command c = queue.pop();

            if (c.verb == "finish" || c.verb == "eof") {
                std::cout << (c.verb == "eof" ? "Controller gone (stdin closed)." : "Finish requested.")
                          << std::endl;
                stopPoseThread();
                if (!capturedNodes.empty()) {
                    saveGraph();
                }
                return;   // ~SlamPoseCapture sends 1901 (stop mapping, relocation and navigation)
            }

            if (c.verb == "relocate") {
                if (relocatedSuccessfully_) {
                    emit("error", {{"message", "Already relocated"}, {"fatal", false}});
                } else if (relocate()) {
                    relocatedSuccessfully_ = true;
                    startPoseThread();
                }
                continue;
            }

            if (c.verb == "capture") {
                if (!relocatedSuccessfully_) {
                    emit("error", {{"message", "Relocate before capturing nodes"}, {"fatal", false}});
                } else {
                    captureNode(false, c.arg, c.source);
                }
                continue;
            }

            emit("error", {{"message", "Unknown command: " + c.verb}, {"fatal", false}});
        }
    }

    unsigned char SlamPoseCapture::getKeyInput()
    {
        termios tms_old, tms_new;
        tcgetattr(0, &tms_old);
        tms_new = tms_old;
        tms_new.c_lflag &= ~(ICANON | ECHO);
        tcsetattr(0, TCSANOW, &tms_new);
        unsigned char ch = getchar();
        tcsetattr(0, TCSANOW, &tms_old);
        return ch;
    }

    void SlamPoseCapture::waitForUserInput()
    {
        while (true)
        {
            unsigned char key = getKeyInput();

            if (key == 'q' || key == 'Q') {
                std::cout << "\nExiting..." << std::endl;
                if (!capturedNodes.empty()) {
                    saveGraph();
                }
                break;
            }
            else if (key == '\n' || key == '\r') {
                std::lock_guard<std::mutex> lock(captureMutex_);
                if (!relocatedSuccessfully_) {
                    if (relocate()) {
                        relocatedSuccessfully_ = true;
                        std::cout << "\n\033[32mRelocation complete! Ready to capture graph nodes.\033[0m" << std::endl;
                        std::cout << "Current position: ";
                        currentPose.printInfo();
                        std::cout << "\nPress ENTER to capture current position as a node (you'll be asked for a name)." << std::endl;
                        std::cout << "Press 'q' to quit and save." << std::endl;
                    } else {
                        std::cout << "\n\033[31mRelocation failed. Press ENTER to retry, or 'q' to quit.\033[0m" << std::endl;
                    }
                } else {
                    captureNode();
                    std::cout << "Total nodes captured: " << capturedNodes.size() << std::endl;
                    std::cout << "\nMove robot to next position, then press ENTER to capture another node, or 'q' to quit and save." << std::endl;
                }
            }
            else {
                if (!relocatedSuccessfully_) {
                    std::cout << "\nPress ENTER to attempt relocation, or 'q' to quit." << std::endl;
                } else {
                    std::cout << "\nMove robot to desired position, then press ENTER to capture node, or 'q' to quit and save." << std::endl;
                }
            }
        }
    }
}

int main(int argc, const char **argv)
{
    // Collect positional args and the optional --relocate-from flag. The flag may
    // appear anywhere after the program name; positionals keep their original order.
    std::vector<std::string> positionals;
    int relocateFromId = -1;
    std::string registryDir = "/home/unitree/map_registry";
    bool jsonMode = false;
    for (int i = 1; i < argc; ++i) {
        if (std::string(argv[i]) == "--json") jsonMode = true;
    }

    // --json: stdout carries events only; everything printed goes to stderr (the log)
    std::unique_ptr<tools::protocol::EventWriter> events;
    if (jsonMode) {
        const int eventFd = tools::protocol::redirectStdoutToStderr();
        if (eventFd < 0) {
            std::cerr << "Cannot set up --json output" << std::endl;
            return -1;
        }
        events = std::make_unique<tools::protocol::EventWriter>(eventFd);
    }
    auto usageError = [&events](const std::string& message) {
        if (events) events->emit("error", {{"message", message}, {"fatal", true}});
    };

    for (int i = 1; i < argc; ++i) {
        std::string arg = argv[i];
        if (arg == "--json") {
            continue;
        } else if (arg == "--relocate-from") {
            if (i + 1 >= argc) {
                std::cout << "Error: --relocate-from requires a node id argument." << std::endl;
                usageError("--relocate-from requires a node id argument");
                exit(-1);
            }
            try {
                relocateFromId = std::stoi(argv[++i]);
            } catch (const std::exception&) {
                std::cout << "Error: invalid node id for --relocate-from: " << argv[i] << std::endl;
                usageError(std::string("Invalid node id for --relocate-from: ") + argv[i]);
                exit(-1);
            }
        } else if (arg == "--registry-dir") {
            if (i + 1 >= argc) {
                std::cout << "Error: --registry-dir requires a directory argument." << std::endl;
                usageError("--registry-dir requires a directory argument");
                exit(-1);
            }
            registryDir = argv[++i];
        } else {
            positionals.push_back(arg);
        }
    }

    if (positionals.size() < 3)
    {
        std::cout << "Usage: " << argv[0] << " networkInterface pc2MapPath nxGraphPath [--relocate-from nodeId] [--registry-dir dir]" << std::endl;
        std::cout << "Example: " << argv[0] << " br0 /home/unitree/maps/<site>.pcd /home/unitree/poses/<site>.json" << std::endl;
        std::cout << "Example: " << argv[0] << " br0 /home/unitree/maps/<site>.pcd /home/unitree/poses/<site>.json --relocate-from 14" << std::endl;
        std::cout << "\nArguments:" << std::endl;
        std::cout << "  networkInterface   - Network interface for robot communication (e.g., br0)" << std::endl;
        std::cout << "  pc2MapPath         - Full path to an existing map file on PC2 (must be .pcd file)" << std::endl;
        std::cout << "  graphOutputPath    - Full path where graph will be saved (must be .json file)" << std::endl;
        std::cout << "  --relocate-from id - Optional: use the pose of an existing graph node as the" << std::endl;
        std::cout << "                       relocation initial guess instead of the origin (0,0,0)." << std::endl;
        std::cout << "                       Only valid when the robot is physically standing at that node." << std::endl;
        std::cout << "  --registry-dir dir - Optional: NX directory holding maps.json (default /home/unitree/map_registry)." << std::endl;
        std::cout << "  --json             - Optional: events on stdout, commands on stdin (the web app)." << std::endl;
        usageError("Usage: networkInterface pc2MapPath nxGraphPath [--relocate-from id] [--registry-dir dir]");
        exit(-1);
    }

    unitree::robot::ChannelFactory::Instance()->Init(0, positionals[0].c_str());

    nlohmann::json summary;
    {
        // Never freed: the detached stdin reader thread holds it until the process ends
        auto& queue = *new tools::protocol::CommandQueue();
        unitree::robot::slam::SlamPoseCapture poseCapture(positionals[1], positionals[2], registryDir);

        poseCapture.setRelocateFromId(relocateFromId);
        if (events) {
            poseCapture.setJsonMode(events.get(), &queue);
        }
        poseCapture.Init();
        poseCapture.SetTimeout(10.0f);
        poseCapture.startControllerInput();

        if (events) {
            events->emit("ready", poseCapture.readyInfo());
            tools::protocol::startStdinReader(queue);
            poseCapture.runCommandLoop(queue);
        } else {
            poseCapture.waitForUserInput();
        }
        summary = poseCapture.summary();
    }   // the destructor sends 1901 (stop mapping, relocation and navigation)

    if (events) {
        events->emit("done", summary);
    }
    std::cout << "SLAM graph builder finished." << std::endl;
    return 0;
}
