/**
 * @file recovery_handler.cpp
 * @brief Implementation of configurable recovery handler for navigation failures
 */

#include "navigation/recovery_handler.hpp"
#include "navigation/navigation_controller.hpp"
#include "navigation/config.hpp"
#include "navigation/path_finder.hpp"
#include "slam/slam_adapter.hpp"
#include <iostream>
#include <thread>
#include <chrono>
#include <cmath>

namespace {
    // Hardcoded home node ID. Change this value (and update docs/RECOVERY_STRATEGIES.md)
    // if the home/charge node is ever moved to a different graph node.
    // Search for HOME_NODE_ID in this file to find all usages.
    static constexpr int HOME_NODE_ID = 0;
}

namespace navigation {

// ============================================================================
// Construction
// ============================================================================

RecoveryHandler::RecoveryHandler(INavigationAccessor* nav_accessor,
                                 slam::ISlamAdapter* slam_adapter)
    : nav_accessor_(nav_accessor)
    , slam_adapter_(slam_adapter) {

    if (!nav_accessor_) {
        throw std::invalid_argument("RecoveryHandler requires non-null nav_accessor");
    }
    if (!slam_adapter_) {
        throw std::invalid_argument("RecoveryHandler requires non-null slam_adapter");
    }

    loadPolicies();
    std::cout << "[RecoveryHandler] Initialized with " << policies_.size()
              << " recovery policies" << std::endl;
}

// ============================================================================
// Session Reset
// ============================================================================

void RecoveryHandler::resetSession() {
    accumulated_excluded_edges_.clear();
    repath_attempt_count_ = 0;
    last_failure_.clear();
}

// ============================================================================
// Main Entry Point
// ============================================================================

RecoveryOutcome RecoveryHandler::handleFailure(const FailureContext& context) {
    std::cerr << "[RecoveryHandler] Handling failure: " << toString(context.reason)
              << " at path index " << context.failed_index
              << " (target node " << context.target_node_id
              << ", last confirmed " << context.last_confirmed_node_id << ")"
              << std::endl;

    last_failure_.clear();
    RecoveryPolicy policy = sanitise(context.reason, getPolicyFor(context.reason), /*quiet=*/false);

    std::cout << "[RecoveryHandler] Using primary strategy for "
              << toString(context.reason) << std::endl;

    RecoveryOutcome outcome = executeStrategy(policy.primary_strategy, policy, context);

    // The fallback runs only when the primary strategy ITSELF failed
    // (RECOVERY_FAILED). A terminal-success result (FAILED = mission failed but
    // robot backtracked safely to a known node) must NOT trigger the fallback:
    // running ABORT after a successful backtrack would shut down SLAM, wipe the
    // known position, and rewrite the safe outcome into RECOVERY_FAILED.
    if (outcome.result == NavResult::RECOVERY_FAILED
        && policy.fallback_strategy != policy.primary_strategy) {
        std::cout << "[RecoveryHandler] Primary strategy failed, trying fallback" << std::endl;
        outcome = executeStrategy(policy.fallback_strategy, policy, context);
    }

    return outcome;
}

// ============================================================================
// Strategy Dispatch
// ============================================================================

RecoveryOutcome RecoveryHandler::executeStrategy(RecoveryStrategy strategy,
                                                  const RecoveryPolicy& policy,
                                                  const FailureContext& context) {
    switch (strategy) {
        case RecoveryStrategy::RETRY_HOP:
            return executeRetryHop(policy, context);
        case RecoveryStrategy::BACKTRACK_TO_LAST_CONFIRMED:
            return executeBacktrackToLastConfirmed(context);
        case RecoveryStrategy::BACKTRACK_TO_START:
            return executeBacktrackToStart(context);
        case RecoveryStrategy::BACKTRACK_THEN_RETRY:
            return executeBacktrackThenRetry(policy, context);
        case RecoveryStrategy::BACKTRACK_THEN_REPATH:
            return executeBacktrackThenRepath(policy, context);
        case RecoveryStrategy::BACKTRACK_THEN_RETURN_HOME:
            return executeBacktrackThenReturnHome(context);
        case RecoveryStrategy::REPATH:
            return executeRepath(policy, context);
        case RecoveryStrategy::ABORT:
            return executeAbort(context);
        case RecoveryStrategy::RE_RELOCATE:
            return executeReRelocate(policy, context);
        default:
            std::cerr << "[RecoveryHandler] Unknown strategy, falling back to ABORT" << std::endl;
            return executeAbort(context);
    }
}

// ============================================================================
// Strategy Executors
// ============================================================================

RecoveryOutcome RecoveryHandler::executeRetryHop(const RecoveryPolicy& policy,
                                                  const FailureContext& context) {
    if (policy.max_retries <= 0) {
        std::cerr << "[RecoveryHandler] RETRY_HOP: max_retries=" << policy.max_retries
                  << ", nothing to retry (misconfiguration)" << std::endl;
        return backtrackToSafeAndFail(context);
    }

    GraphNode node = nav_accessor_->getNodeForPathNavigation(
        context.original_path, context.failed_index);

    auto timeout = std::chrono::duration_cast<std::chrono::milliseconds>(
        Config::instance().getNavigationTimeout());

    for (int attempt = 1; attempt <= policy.max_retries; ++attempt) {
        std::cout << "[RecoveryHandler] RETRY_HOP: attempt " << attempt
                  << "/" << policy.max_retries
                  << " for node " << context.target_node_id << std::endl;

        // Backoff before retry — first attempt is immediate, subsequent waits are linear
        if (attempt > 1) {
            int backoff_sec = policy.retry_backoff_sec * (attempt - 1);
            std::cout << "[RecoveryHandler] RETRY_HOP: waiting " << backoff_sec
                      << "s before attempt " << attempt << std::endl;
            auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(backoff_sec);
            while (std::chrono::steady_clock::now() < deadline) {
                if (nav_accessor_->isCancelRequested()) {
                    std::cout << "[RecoveryHandler] RETRY_HOP: cancelled during backoff" << std::endl;
                    return RecoveryOutcome{NavResult::CANCELLED, false, {}, 0};
                }
                if (nav_accessor_->isEmergencyStopRequested()) {
                    std::cerr << "[RecoveryHandler] RETRY_HOP: emergency stop during backoff" << std::endl;
                    slam_adapter_->cancel_navigation();
                    nav_accessor_->setCurrentNodeId(-1);
                    return RecoveryOutcome{NavResult::RECOVERY_FAILED, false, {}, 0};
                }
                std::this_thread::sleep_for(std::chrono::milliseconds(100));
            }
        }

        // Pre-attempt cancel/stop checks
        if (nav_accessor_->isCancelRequested()) {
            std::cout << "[RecoveryHandler] RETRY_HOP: cancelled before attempt " << attempt << std::endl;
            return RecoveryOutcome{NavResult::CANCELLED, false, {}, 0};
        }
        if (nav_accessor_->isEmergencyStopRequested()) {
            std::cerr << "[RecoveryHandler] RETRY_HOP: emergency stop before attempt " << attempt << std::endl;
            slam_adapter_->cancel_navigation();
            nav_accessor_->setCurrentNodeId(-1);
            return RecoveryOutcome{NavResult::RECOVERY_FAILED, false, {}, 0};
        }

        HopResult hop = nav_accessor_->navigateToNode(node, timeout);

        if (hop == HopResult::ARRIVED) {
            std::cout << "[RecoveryHandler] RETRY_HOP: succeeded on attempt " << attempt << std::endl;
            nav_accessor_->setCurrentNodeId(context.target_node_id);
            return RecoveryOutcome{NavResult::DONE, true,
                                   context.original_path, context.failed_index + 1};
        }

        if (hop == HopResult::POSITION_LOST || hop == HopResult::LOCALISATION_LOST) {
            std::cerr << "[RecoveryHandler] RETRY_HOP: " << toString(hop) << ", cannot continue" << std::endl;
            nav_accessor_->setCurrentNodeId(-1);
            return RecoveryOutcome{NavResult::RECOVERY_FAILED, false, {}, 0};
        }

        if (hop == HopResult::SLAM_INTERRUPTED) {
            std::cerr << "[RecoveryHandler] RETRY_HOP: SLAM interrupted, aborting retries" << std::endl;
            nav_accessor_->setCurrentNodeId(-1);
            return RecoveryOutcome{NavResult::RECOVERY_FAILED, false, {}, 0};
        }

        if (hop == HopResult::PAUSE_FAILED) {
            // Paused past the cap, or 1201/1202 failed: the hop was stopped with 1203
            // and the path is over. Retrying would start the robot again.
            std::cerr << "[RecoveryHandler] RETRY_HOP: pause failed, aborting retries" << std::endl;
            nav_accessor_->setCurrentNodeId(-1);
            return RecoveryOutcome{NavResult::RECOVERY_FAILED, false, {}, 0};
        }

        // SLAM_FAILED or FALSE_ARRIVAL — retryable
        std::cerr << "[RecoveryHandler] RETRY_HOP: attempt " << attempt
                  << " failed (" << toString(hop) << "), retrying..." << std::endl;
    }

    // All retries exhausted — best-effort: return to the last confirmed node and
    // skip this waypoint instead of escalating to RECOVERY_FAILED.
    std::cerr << "[RecoveryHandler] RETRY_HOP: all " << policy.max_retries
              << " retries exhausted for node " << context.target_node_id << std::endl;
    return backtrackToSafeAndFail(context);
}

// ============================================================================
// Shared Navigation Helpers
// ============================================================================

bool RecoveryHandler::isAlreadyAtNode(const GraphNode& node) const {
    if (!slam_adapter_->has_valid_pose()) {
        // Pose unknown/stale — don't assume; fall through to a real goal,
        // which will detect position loss.
        return false;
    }
    auto pose = slam_adapter_->get_current_pose();
    if (!pose) {
        return false;
    }
    float dist = PathFinder::distance(pose->x, pose->y, pose->z,
                                      node.x, node.y, node.z);
    return dist <= Config::instance().getNodeArrivalTolerance();
}

HopResult RecoveryHandler::performSingleHopBacktrack(int from_id, int node_id) {
    // The robot is somewhere on the failed hop's edge, so that edge's settings
    // apply on the way back: a hop that failed past a door backtracks through it
    // blind, as it came
    const GraphNode node = nav_accessor_->getNodeForHop(from_id, node_id);
    if (node.id < 0) {
        std::cerr << "[RecoveryHandler] performSingleHopBacktrack: node "
                  << node_id << " not found in graph" << std::endl;
        return HopResult::SLAM_FAILED;
    }

    if (isAlreadyAtNode(node)) {
        std::cout << "[RecoveryHandler] performSingleHopBacktrack: already within arrival "
                     "tolerance of node " << node_id << " — skipping degenerate goal" << std::endl;
        return HopResult::ARRIVED;
    }

    auto timeout = std::chrono::duration_cast<std::chrono::milliseconds>(
        Config::instance().getNavigationTimeout());

    return nav_accessor_->navigateToNode(node, timeout);
}

bool RecoveryHandler::performMultiHopNavigate(const std::vector<int>& path) {
    auto timeout = std::chrono::duration_cast<std::chrono::milliseconds>(
        Config::instance().getNavigationTimeout());

    for (size_t i = 1; i < path.size(); ++i) {
        if (nav_accessor_->isCancelRequested()) {
            std::cout << "[RecoveryHandler] performMultiHopNavigate: cancelled at hop " << i << std::endl;
            return false;
        }
        if (nav_accessor_->isEmergencyStopRequested()) {
            std::cerr << "[RecoveryHandler] performMultiHopNavigate: emergency stop at hop " << i << std::endl;
            slam_adapter_->cancel_navigation();
            nav_accessor_->setCurrentNodeId(-1);
            return false;
        }

        GraphNode node = nav_accessor_->getNodeForPathNavigation(path, i);
        if (node.id < 0) {
            std::cerr << "[RecoveryHandler] performMultiHopNavigate: node at index "
                      << i << " not found" << std::endl;
            nav_accessor_->setCurrentNodeId(-1);
            return false;
        }

        if (isAlreadyAtNode(node)) {
            std::cout << "[RecoveryHandler] performMultiHopNavigate: already within arrival "
                         "tolerance of node " << path[i] << " — skipping degenerate hop" << std::endl;
            nav_accessor_->setCurrentNodeId(path[i]);
            continue;
        }

        HopResult hop = nav_accessor_->navigateToNode(node, timeout);
        if (hop != HopResult::ARRIVED) {
            std::cerr << "[RecoveryHandler] performMultiHopNavigate: hop to node "
                      << path[i] << " failed (" << toString(hop) << ")" << std::endl;
            // A hop aborted by a user cancel is not a position loss — the robot
            // stopped cleanly and its last confirmed node is still valid. Callers
            // map this to CANCELLED via isCancelRequested().
            if (nav_accessor_->isCancelRequested()) {
                std::cout << "[RecoveryHandler] performMultiHopNavigate: hop failure "
                          << "caused by cancel, keeping known position" << std::endl;
                return false;
            }
            nav_accessor_->setCurrentNodeId(-1);
            return false;
        }

        nav_accessor_->setCurrentNodeId(path[i]);
    }
    return true;
}

RecoveryOutcome RecoveryHandler::backtrackToSafeAndFail(const FailureContext& context) {
    if (nav_accessor_->isCancelRequested()) {
        return RecoveryOutcome{NavResult::CANCELLED, false, {}, 0};
    }
    if (nav_accessor_->isEmergencyStopRequested()) {
        std::cerr << "[RecoveryHandler] backtrackToSafeAndFail: emergency stop" << std::endl;
        slam_adapter_->cancel_navigation();
        nav_accessor_->setCurrentNodeId(-1);
        return RecoveryOutcome{NavResult::RECOVERY_FAILED, false, {}, 0};
    }

    std::cout << "[RecoveryHandler] Best-effort: backtracking to last confirmed node "
              << context.last_confirmed_node_id
              << " so the waypoint can be skipped safely" << std::endl;

    HopResult hop = performSingleHopBacktrack(context.target_node_id, context.last_confirmed_node_id);

    if (hop == HopResult::ARRIVED) {
        nav_accessor_->setCurrentNodeId(context.last_confirmed_node_id);
        return RecoveryOutcome{NavResult::FAILED, false, {}, 0};
    }

    std::cerr << "[RecoveryHandler] backtrackToSafeAndFail: backtrack failed ("
              << toString(hop) << "), position unknown" << std::endl;
    nav_accessor_->setCurrentNodeId(-1);
    return RecoveryOutcome{NavResult::RECOVERY_FAILED, false, {}, 0};
}

// ============================================================================
// Backtrack Strategies
// ============================================================================

RecoveryOutcome RecoveryHandler::executeBacktrackToLastConfirmed(const FailureContext& context) {
    std::cout << "[RecoveryHandler] BACKTRACK_TO_LAST_CONFIRMED: navigating back to node "
              << context.last_confirmed_node_id << std::endl;

    if (nav_accessor_->isCancelRequested()) {
        return RecoveryOutcome{NavResult::CANCELLED, false, {}, 0};
    }
    if (nav_accessor_->isEmergencyStopRequested()) {
        std::cerr << "[RecoveryHandler] BACKTRACK_TO_LAST_CONFIRMED: emergency stop" << std::endl;
        slam_adapter_->cancel_navigation();
        nav_accessor_->setCurrentNodeId(-1);
        return RecoveryOutcome{NavResult::RECOVERY_FAILED, false, {}, 0};
    }

    HopResult hop = performSingleHopBacktrack(context.target_node_id, context.last_confirmed_node_id);

    if (hop == HopResult::ARRIVED) {
        std::cout << "[RecoveryHandler] BACKTRACK_TO_LAST_CONFIRMED: reached node "
                  << context.last_confirmed_node_id << std::endl;
        nav_accessor_->setCurrentNodeId(context.last_confirmed_node_id);
        return RecoveryOutcome{NavResult::FAILED, false, {}, 0};
    }

    std::cerr << "[RecoveryHandler] BACKTRACK_TO_LAST_CONFIRMED: backtrack failed ("
              << toString(hop) << ")" << std::endl;
    nav_accessor_->setCurrentNodeId(-1);
    return RecoveryOutcome{NavResult::RECOVERY_FAILED, false, {}, 0};
}

RecoveryOutcome RecoveryHandler::executeBacktrackToStart(const FailureContext& context) {
    int start_node = context.original_path.empty() ? -1 : context.original_path[0];
    std::cout << "[RecoveryHandler] BACKTRACK_TO_START: navigating back to start node "
              << start_node << std::endl;

    if (start_node < 0) {
        std::cerr << "[RecoveryHandler] BACKTRACK_TO_START: empty original path" << std::endl;
        nav_accessor_->setCurrentNodeId(-1);
        return RecoveryOutcome{NavResult::RECOVERY_FAILED, false, {}, 0};
    }

    if (nav_accessor_->isCancelRequested()) {
        return RecoveryOutcome{NavResult::CANCELLED, false, {}, 0};
    }
    if (nav_accessor_->isEmergencyStopRequested()) {
        slam_adapter_->cancel_navigation();
        nav_accessor_->setCurrentNodeId(-1);
        return RecoveryOutcome{NavResult::RECOVERY_FAILED, false, {}, 0};
    }

    std::vector<int> backtrack_path = nav_accessor_->findPathBFS(
        context.last_confirmed_node_id, start_node);
    if (backtrack_path.empty()) {
        std::cerr << "[RecoveryHandler] BACKTRACK_TO_START: no path from "
                  << context.last_confirmed_node_id << " to " << start_node << std::endl;
        nav_accessor_->setCurrentNodeId(-1);
        return RecoveryOutcome{NavResult::RECOVERY_FAILED, false, {}, 0};
    }

    if (!performMultiHopNavigate(backtrack_path)) {
        if (nav_accessor_->isCancelRequested()) {
            return RecoveryOutcome{NavResult::CANCELLED, false, {}, 0};
        }
        return RecoveryOutcome{NavResult::RECOVERY_FAILED, false, {}, 0};
    }

    std::cout << "[RecoveryHandler] BACKTRACK_TO_START: reached start node " << start_node << std::endl;
    nav_accessor_->setCurrentNodeId(start_node);
    return RecoveryOutcome{NavResult::FAILED, false, {}, 0};
}

// ============================================================================
// Repath Strategy
// ============================================================================

RecoveryOutcome RecoveryHandler::executeRepath(const RecoveryPolicy& policy,
                                                const FailureContext& context,
                                                bool robot_at_last_confirmed) {
    // Check attempt limit. max_retries=0 means unlimited (BFS will exhaust all alternate paths naturally).
    if (policy.max_retries > 0 && repath_attempt_count_ >= policy.max_retries) {
        std::cerr << "[RecoveryHandler] REPATH: max repath attempts ("
                  << policy.max_retries << ") exhausted, skipping waypoint" << std::endl;
        if (robot_at_last_confirmed) {
            nav_accessor_->setCurrentNodeId(context.last_confirmed_node_id);
            return RecoveryOutcome{NavResult::FAILED, false, {}, 0};
        }
        return backtrackToSafeAndFail(context);
    }

    // Exclude all edges touching the failed target node, not just the one we came from.
    // If the node itself is physically blocked, routing through it via any other
    // predecessor would also fail — so treat it as fully unreachable for this session.
    const GraphNode* failed_node = nav_accessor_->getNode(context.target_node_id);
    if (failed_node) {
        for (int neighbor_id : failed_node->neighbors) {
            accumulated_excluded_edges_.insert(
                PathFinder::makeEdge(context.target_node_id, neighbor_id));
        }
    } else {
        // Node not in graph — at minimum exclude the edge we tried
        accumulated_excluded_edges_.insert(
            PathFinder::makeEdge(context.last_confirmed_node_id, context.target_node_id));
    }
    repath_attempt_count_++;

    std::cout << "[RecoveryHandler] REPATH: finding alternate route from "
              << context.last_confirmed_node_id << " to goal, avoiding "
              << accumulated_excluded_edges_.size() << " edge(s) (attempt " << repath_attempt_count_;
    if (policy.max_retries > 0) {
        std::cout << "/" << policy.max_retries;
    }
    std::cout << ")" << std::endl;

    if (nav_accessor_->isCancelRequested()) {
        return RecoveryOutcome{NavResult::CANCELLED, false, {}, 0};
    }
    if (nav_accessor_->isEmergencyStopRequested()) {
        slam_adapter_->cancel_navigation();
        nav_accessor_->setCurrentNodeId(-1);
        return RecoveryOutcome{NavResult::RECOVERY_FAILED, false, {}, 0};
    }

    if (context.original_path.empty()) {
        std::cerr << "[RecoveryHandler] REPATH: empty original path" << std::endl;
        nav_accessor_->setCurrentNodeId(-1);
        return RecoveryOutcome{NavResult::RECOVERY_FAILED, false, {}, 0};
    }

    int goal = context.original_path.back();
    std::vector<int> new_path = nav_accessor_->findPathBFS(
        context.last_confirmed_node_id, goal, accumulated_excluded_edges_);

    if (new_path.empty()) {
        // No alternate route — includes the by-design case where the failed node
        // IS the goal (node-level exclusion makes the goal unreachable). Best-effort:
        // the waypoint is skipped and the mission continues from a known node.
        std::cerr << "[RecoveryHandler] REPATH: no alternate path found to goal " << goal
                  << " (excluded " << accumulated_excluded_edges_.size()
                  << " edges), skipping waypoint" << std::endl;
        if (robot_at_last_confirmed) {
            nav_accessor_->setCurrentNodeId(context.last_confirmed_node_id);
            return RecoveryOutcome{NavResult::FAILED, false, {}, 0};
        }
        return backtrackToSafeAndFail(context);
    }

    std::cout << "[RecoveryHandler] REPATH: found alternate path with "
              << new_path.size() << " nodes" << std::endl;
    // fire_callback=false: robot did not arrive at ctx.target_node_id, still at last_confirmed
    // resume_index=1: robot is at new_path[0] (= last_confirmed_node_id), start from index 1
    return RecoveryOutcome{NavResult::DONE, true, new_path, 1, false};
}

// ============================================================================
// Composite Backtrack Strategies
// ============================================================================

RecoveryOutcome RecoveryHandler::executeBacktrackThenRetry(const RecoveryPolicy& policy,
                                                            const FailureContext& context) {
    std::cout << "[RecoveryHandler] BACKTRACK_THEN_RETRY: backtracking to node "
              << context.last_confirmed_node_id << " then retrying hop" << std::endl;

    if (nav_accessor_->isCancelRequested()) {
        return RecoveryOutcome{NavResult::CANCELLED, false, {}, 0};
    }
    if (nav_accessor_->isEmergencyStopRequested()) {
        slam_adapter_->cancel_navigation();
        nav_accessor_->setCurrentNodeId(-1);
        return RecoveryOutcome{NavResult::RECOVERY_FAILED, false, {}, 0};
    }

    HopResult hop = performSingleHopBacktrack(context.target_node_id, context.last_confirmed_node_id);
    if (hop != HopResult::ARRIVED) {
        std::cerr << "[RecoveryHandler] BACKTRACK_THEN_RETRY: backtrack failed ("
                  << toString(hop) << ")" << std::endl;
        nav_accessor_->setCurrentNodeId(-1);
        return RecoveryOutcome{NavResult::RECOVERY_FAILED, false, {}, 0};
    }

    nav_accessor_->setCurrentNodeId(context.last_confirmed_node_id);
    std::cout << "[RecoveryHandler] BACKTRACK_THEN_RETRY: backtrack succeeded, retrying hop" << std::endl;
    return executeRetryHop(policy, context);
}

RecoveryOutcome RecoveryHandler::executeBacktrackThenRepath(const RecoveryPolicy& policy,
                                                             const FailureContext& context) {
    // Check attempt limit before committing to a backtrack.
    // max_retries=0 means unlimited (BFS will exhaust all alternate paths naturally).
    if (policy.max_retries > 0 && repath_attempt_count_ >= policy.max_retries) {
        std::cerr << "[RecoveryHandler] BACKTRACK_THEN_REPATH: max repath attempts ("
                  << policy.max_retries << ") exhausted, skipping waypoint" << std::endl;
        return backtrackToSafeAndFail(context);
    }

    std::cout << "[RecoveryHandler] BACKTRACK_THEN_REPATH: backtracking to node "
              << context.last_confirmed_node_id << " then repathfinding" << std::endl;

    if (nav_accessor_->isCancelRequested()) {
        return RecoveryOutcome{NavResult::CANCELLED, false, {}, 0};
    }
    if (nav_accessor_->isEmergencyStopRequested()) {
        slam_adapter_->cancel_navigation();
        nav_accessor_->setCurrentNodeId(-1);
        return RecoveryOutcome{NavResult::RECOVERY_FAILED, false, {}, 0};
    }

    HopResult hop = performSingleHopBacktrack(context.target_node_id, context.last_confirmed_node_id);
    if (hop != HopResult::ARRIVED) {
        std::cerr << "[RecoveryHandler] BACKTRACK_THEN_REPATH: backtrack failed ("
                  << toString(hop) << ")" << std::endl;
        nav_accessor_->setCurrentNodeId(-1);
        return RecoveryOutcome{NavResult::RECOVERY_FAILED, false, {}, 0};
    }

    nav_accessor_->setCurrentNodeId(context.last_confirmed_node_id);
    std::cout << "[RecoveryHandler] BACKTRACK_THEN_REPATH: backtrack succeeded, repathfinding" << std::endl;
    return executeRepath(policy, context, /*robot_at_last_confirmed=*/true);
}

RecoveryOutcome RecoveryHandler::executeBacktrackThenReturnHome(const FailureContext& context) {
    std::cout << "[RecoveryHandler] BACKTRACK_THEN_RETURN_HOME: backtracking to node "
              << context.last_confirmed_node_id << " then navigating home (node "
              << HOME_NODE_ID << ")" << std::endl;

    if (nav_accessor_->isCancelRequested()) {
        return RecoveryOutcome{NavResult::CANCELLED, false, {}, 0};
    }
    if (nav_accessor_->isEmergencyStopRequested()) {
        slam_adapter_->cancel_navigation();
        nav_accessor_->setCurrentNodeId(-1);
        return RecoveryOutcome{NavResult::RECOVERY_FAILED, false, {}, 0};
    }

    HopResult hop = performSingleHopBacktrack(context.target_node_id, context.last_confirmed_node_id);
    if (hop != HopResult::ARRIVED) {
        std::cerr << "[RecoveryHandler] BACKTRACK_THEN_RETURN_HOME: backtrack failed ("
                  << toString(hop) << ")" << std::endl;
        nav_accessor_->setCurrentNodeId(-1);
        return RecoveryOutcome{NavResult::RECOVERY_FAILED, false, {}, 0};
    }

    nav_accessor_->setCurrentNodeId(context.last_confirmed_node_id);

    std::vector<int> home_path = nav_accessor_->findPathBFS(
        context.last_confirmed_node_id, HOME_NODE_ID);
    if (home_path.empty()) {
        std::cerr << "[RecoveryHandler] BACKTRACK_THEN_RETURN_HOME: no path from "
                  << context.last_confirmed_node_id << " to home node " << HOME_NODE_ID << std::endl;
        nav_accessor_->setCurrentNodeId(-1);
        return RecoveryOutcome{NavResult::RECOVERY_FAILED, false, {}, 0};
    }

    std::cout << "[RecoveryHandler] BACKTRACK_THEN_RETURN_HOME: navigating home via "
              << home_path.size() << " nodes" << std::endl;

    if (!performMultiHopNavigate(home_path)) {
        if (nav_accessor_->isCancelRequested()) {
            return RecoveryOutcome{NavResult::CANCELLED, false, {}, 0};
        }
        return RecoveryOutcome{NavResult::RECOVERY_FAILED, false, {}, 0};
    }

    std::cout << "[RecoveryHandler] BACKTRACK_THEN_RETURN_HOME: reached home node "
              << HOME_NODE_ID << std::endl;
    nav_accessor_->setCurrentNodeId(HOME_NODE_ID);
    return RecoveryOutcome{NavResult::FAILED, false, {}, 0};
}

RecoveryOutcome RecoveryHandler::executeAbort(const FailureContext& context) {
    std::cout << "[RecoveryHandler] Executing ABORT - cancelling navigation" << std::endl;

    // 1901 (stop mapping, relocation and navigation) for every reason, SLAM_INTERRUPTED
    // included. On the A2-W, SLAM runs on PC2 and nothing restarts it: 1901 makes PC2's
    // controller send StopMove to the body once. If SLAM is wedged, the robot stays in
    // CRITICAL_ERROR until an operator sends ClearError.
    slam_adapter_->cancel_navigation();

    nav_accessor_->setCurrentNodeId(-1);
    return RecoveryOutcome{NavResult::RECOVERY_FAILED, false, {}, 0};
}

// ============================================================================
// Re-relocation (docs/RE_RELOCATE_PLAN.md)
// ============================================================================

namespace {

bool isLoss(HopResult r) {
    return r == HopResult::LOCALISATION_LOST || r == HopResult::POSITION_LOST;
}

/** A failure on the retried hop that means the localisation went again: the loop guard */
bool lostAgain(HopResult r) {
    return isLoss(r) || r == HopResult::SLAM_INTERRUPTED;
}

}  // namespace

slam::RelocationProcedure::Params RecoveryHandler::relocationParams() const {
    slam::RelocationProcedure::Params p;
    if (relocation_params_) {
        p = *relocation_params_;
    } else {
        p.stability_duration = std::chrono::duration_cast<std::chrono::milliseconds>(
            Config::instance().getRelocateStabilityDuration());
        p.drift_tolerance = Config::instance().getRelocateStabilityDriftTolerance();
    }
    if (!p.sleep) {
        p.sleep = [](std::chrono::milliseconds d) { std::this_thread::sleep_for(d); };
    }
    if (!p.now_ms) {
        p.now_ms = []() {
            return static_cast<uint64_t>(std::chrono::duration_cast<std::chrono::milliseconds>(
                std::chrono::steady_clock::now().time_since_epoch()).count());
        };
    }
    p.log_prefix = "[RecoveryHandler] RE_RELOCATE:";
    p.max_offset_m = RE_RELOCATE_MAX_OFFSET_M;   // agree with the leg-odometry estimate
    p.max_yaw_deg = RE_RELOCATE_MAX_YAW_DEG;
    p.stop_on_cancel = false;   // finish, then drive home (plan decision 14)
    return p;
}

RecoveryOutcome RecoveryHandler::reRelocateFailed(const FailureContext& context, const std::string& why) {
    (void)context;
    std::cerr << "\033[31m[RecoveryHandler] RE_RELOCATE: giving up: " << why << "\033[0m" << std::endl;
    last_failure_ = "Re-relocation failed (" + why + ") after " + re_relocate_loss_;
    slam_adapter_->note_localisation_event("RE_RELOCATE failed: " + why);
    nav_accessor_->setCurrentNodeId(-1);
    return RecoveryOutcome{NavResult::RECOVERY_FAILED, false, {}, 0};
}

RecoveryOutcome RecoveryHandler::executeReRelocate(const RecoveryPolicy& policy,
                                                   const FailureContext& context) {
    const char* P = "[RecoveryHandler] RE_RELOCATE:";
    slam::RelocationProcedure::Params params = relocationParams();
    params.attempts = policy.max_retries > 0 ? policy.max_retries : 3;
    const auto sleep = params.sleep;
    const auto now_ms = params.now_ms;

    auto estopped = [&]() -> std::optional<RecoveryOutcome> {
        if (!nav_accessor_->isEmergencyStopRequested()) {
            return std::nullopt;
        }
        slam_adapter_->cancel_navigation();
        return reRelocateFailed(context, "emergency stop");
    };

    re_relocate_loss_ = toString(context.reason);
    if (auto out = estopped()) return *out;
    if (!isLoss(context.reason)) {
        return reRelocateFailed(context, std::string(toString(context.reason)) + " is not a lost localisation");
    }

    std::cout << P << " " << toString(context.reason) << " on the hop to node " << context.target_node_id
              << " (last confirmed " << context.last_confirmed_node_id << ")" << std::endl;
    slam_adapter_->note_localisation_event(std::string("RE_RELOCATE start: ") + toString(context.reason) +
                                           " on the hop to node " + std::to_string(context.target_node_id));

    // 1. The anchor: the monitor snapshotted it at the LOST or the 503. A pose that
    //    went stale, or that the controller lost, is marked here, before the 1901
    //    below turns the monitor off and clears its rows
    if (!slam_adapter_->relocation_estimate()) {
        if (context.reason == HopResult::POSITION_LOST) {
            slam_adapter_->mark_position_lost("SLAM position lost (pose stale, or the controller lost it)");
        }
        const uint64_t until = now_ms() + static_cast<uint64_t>(ESTIMATE_TIMEOUT.count());
        while (!slam_adapter_->relocation_estimate() && now_ms() < until) {
            if (auto out = estopped()) return *out;
            sleep(POLL_PERIOD);
        }
    }
    if (auto first = slam_adapter_->relocation_estimate()) {
        re_relocate_loss_ = first->reason.empty() ? re_relocate_loss_ : first->reason;
    } else {
        return reRelocateFailed(context, "no estimate of where the robot is: the localisation monitor is off, "
                                         "or there was nothing to anchor on");
    }

    // 2. Stop PC2: 1901 (stop mapping, relocation and navigation) ends the wrong frame.
    //    PC2 answers with one StopMove to the body. The monitor keeps its snapshot
    slam_adapter_->stop_all_tasks();

    // 3. 1804 needs a robot standing still: wait for the legs to say so
    std::optional<slam::RelocationEstimate> est;
    const uint64_t still_until = now_ms() + static_cast<uint64_t>(STILL_TIMEOUT.count());
    while (true) {
        if (auto out = estopped()) return *out;
        est = slam_adapter_->relocation_estimate();
        if (!est) {
            return reRelocateFailed(context, "the estimate disappeared before the relocation");
        }
        if (est->legs_still) {
            break;
        }
        if (now_ms() >= still_until) {
            return reRelocateFailed(context, "the robot did not come to rest within " +
                                                 std::to_string(STILL_TIMEOUT.count() / 1000) + " s after 1901");
        }
        sleep(POLL_PERIOD);
    }

    // 4. Only a robot that can carry on is relocated (plan decision 10)
    if (est->sport_mode != slam::SPORT_MODE_WALK) {
        return reRelocateFailed(context, "sport mode " + std::to_string(est->sport_mode) +
                                             ", robot not in default walk");
    }
    if (est->fall_since_anchor) {
        return reRelocateFailed(context, "the robot fell since the last trusted pose");
    }

    // 5. The map of this mission's relocation
    const auto map = slam_adapter_->last_map_path();
    if (!map) {
        return reRelocateFailed(context, "no map: no relocation has run this mission");
    }

    // 6. Relocate from the estimate and verify it
    std::cout << P << " relocating from " << slam::describe(*est) << " (" << est->reason << ")" << std::endl;
    slam_adapter_->note_localisation_event("RE_RELOCATE from " + slam::describe(*est));
    slam::Pose guess;
    guess.x = static_cast<float>(est->pose.x);
    guess.y = static_cast<float>(est->pose.y);
    guess.z = static_cast<float>(est->pose.z);
    guess.q_x = 0.0f;
    guess.q_y = 0.0f;
    guess.q_z = static_cast<float>(std::sin(est->pose.yaw / 2.0));
    guess.q_w = static_cast<float>(std::cos(est->pose.yaw / 2.0));

    slam::RelocationProcedure procedure(
        slam_adapter_,
        [this]() { return nav_accessor_->isCancelRequested(); },
        [this]() { return nav_accessor_->isEmergencyStopRequested(); },
        params);
    const auto relocated = procedure.run(*map, guess);
    if (relocated.result == slam::RelocationProcedure::Result::EMERGENCY_STOP) {
        slam_adapter_->cancel_navigation();
        return reRelocateFailed(context, "emergency stop");
    }
    if (relocated.result != slam::RelocationProcedure::Result::SUCCESS) {
        return reRelocateFailed(context, "relocation from " + slam::describe(*est) + " failed after " +
                                             std::to_string(params.attempts) + " attempt(s): " + relocated.error);
    }
    std::cout << P << " relocated" << std::endl;
    slam_adapter_->note_localisation_event("RE_RELOCATE relocated");

    const auto timeout = std::chrono::duration_cast<std::chrono::milliseconds>(
        Config::instance().getNavigationTimeout());
    const GraphNode hop_node = nav_accessor_->getNodeForPathNavigation(context.original_path, context.failed_index);

    // 7a. A cancel landed meanwhile: finish the edge, as any hop a cancel finds in
    //     flight, and let the wrap-up drive home from that node
    if (nav_accessor_->isCancelRequested()) {
        std::cout << P << " cancel pending: finishing the edge to node " << context.target_node_id << std::endl;
        if (auto out = estopped()) return *out;
        const HopResult hop = nav_accessor_->navigateToNode(hop_node, timeout);
        nav_accessor_->setCurrentNodeId(hop == HopResult::ARRIVED ? context.target_node_id : -1);
        return RecoveryOutcome{NavResult::CANCELLED, false, {}, 0};
    }

    // 7b. The anchor predates the last arrival: that arrival happened on a wrong
    //     pose. Drive to the node again before going on (plan decision 12)
    const double since_arrival = nav_accessor_->secondsSinceLastArrival();
    if (since_arrival >= 0.0 && est->anchor_age_s > since_arrival && context.last_confirmed_node_id >= 0) {
        std::cout << P << " the arrival at node " << context.last_confirmed_node_id << " " << since_arrival
                  << " s ago came after the last trusted pose (" << est->anchor_age_s
                  << " s ago): driving there again" << std::endl;
        if (auto out = estopped()) return *out;
        const HopResult back = performSingleHopBacktrack(context.target_node_id, context.last_confirmed_node_id);
        if (back == HopResult::ARRIVED) {
            nav_accessor_->setCurrentNodeId(context.last_confirmed_node_id);
        } else if (lostAgain(back)) {
            return reRelocateFailed(context, "lost again on the way back to node " +
                                                 std::to_string(context.last_confirmed_node_id) + " (" +
                                                 toString(back) + "): one recovery per loss");
        } else if (back == HopResult::PAUSE_FAILED) {
            nav_accessor_->setCurrentNodeId(-1);
            return RecoveryOutcome{NavResult::RECOVERY_FAILED, false, {}, 0};
        } else {
            // Localised, just not there: the hop below goes straight to the target
            std::cerr << P << " could not reach node " << context.last_confirmed_node_id << " ("
                      << toString(back) << "); retrying the hop from here" << std::endl;
        }
    }

    // 7c. Retry the hop. A loss on it is the same loss: no second recovery (decision 6)
    if (auto out = estopped()) return *out;
    if (nav_accessor_->isCancelRequested()) {
        const HopResult hop = nav_accessor_->navigateToNode(hop_node, timeout);
        nav_accessor_->setCurrentNodeId(hop == HopResult::ARRIVED ? context.target_node_id : -1);
        return RecoveryOutcome{NavResult::CANCELLED, false, {}, 0};
    }
    std::cout << P << " retrying the hop to node " << context.target_node_id << std::endl;
    const HopResult hop = nav_accessor_->navigateToNode(hop_node, timeout);

    if (hop == HopResult::ARRIVED) {
        std::cout << P << " recovered: arrived at node " << context.target_node_id << std::endl;
        slam_adapter_->note_localisation_event("RE_RELOCATE recovered at node " +
                                               std::to_string(context.target_node_id));
        nav_accessor_->setCurrentNodeId(context.target_node_id);
        return RecoveryOutcome{NavResult::DONE, true, context.original_path, context.failed_index + 1};
    }
    if (lostAgain(hop)) {
        return reRelocateFailed(context, "lost again on the retried hop to node " +
                                             std::to_string(context.target_node_id) + " (" + toString(hop) +
                                             "): one recovery per loss");
    }
    if (hop == HopResult::PAUSE_FAILED) {
        nav_accessor_->setCurrentNodeId(-1);
        return RecoveryOutcome{NavResult::RECOVERY_FAILED, false, {}, 0};
    }
    if (nav_accessor_->isCancelRequested()) {
        return RecoveryOutcome{NavResult::CANCELLED, false, {}, 0};
    }
    // An obstacle, not a loss: the robot is localised, so skip the waypoint safely
    std::cerr << P << " retried hop failed (" << toString(hop) << "): backtracking, waypoint skipped" << std::endl;
    return backtrackToSafeAndFail(context);
}

// ============================================================================
// Policy Lookup
// ============================================================================

RecoveryPolicy RecoveryHandler::sanitise(HopResult reason, RecoveryPolicy policy, bool quiet) const {
    const RecoveryPolicy abort_policy{RecoveryStrategy::ABORT, 0, 1, RecoveryStrategy::ABORT};
    auto warn = [&](const std::string& what) {
        if (!quiet) {
            std::cerr << "[RecoveryHandler] " << toString(reason) << ": " << what << std::endl;
        }
    };

    if (policy.primary_strategy == RecoveryStrategy::RE_RELOCATE && !isLoss(reason)) {
        warn("RE_RELOCATE applies only to LOCALISATION_LOST and POSITION_LOST; using ABORT");
        return abort_policy;
    }
    // The monitor's latch refuses every hop until a new relocation: nothing but a
    // relocation or ABORT can work
    if (reason == HopResult::LOCALISATION_LOST &&
        policy.primary_strategy != RecoveryStrategy::RE_RELOCATE &&
        policy.primary_strategy != RecoveryStrategy::ABORT) {
        warn("only RE_RELOCATE or ABORT apply; configured strategy ignored, using ABORT");
        return abort_policy;
    }
    if ((reason == HopResult::LOCALISATION_LOST ||
         policy.primary_strategy == RecoveryStrategy::RE_RELOCATE ||
         policy.fallback_strategy == RecoveryStrategy::RE_RELOCATE) &&
        policy.fallback_strategy != RecoveryStrategy::ABORT) {
        warn("the fallback must be ABORT; configured fallback ignored");
        policy.fallback_strategy = RecoveryStrategy::ABORT;
    }
    return policy;
}

bool RecoveryHandler::willReRelocate(HopResult reason) const {
    return sanitise(reason, getPolicyFor(reason), /*quiet=*/true).primary_strategy == RecoveryStrategy::RE_RELOCATE;
}

void RecoveryHandler::setPolicyFor(HopResult reason, RecoveryPolicy policy) {
    policies_[reason] = policy;
}

RecoveryPolicy RecoveryHandler::getPolicyFor(HopResult reason) const {
    auto it = policies_.find(reason);
    if (it != policies_.end()) {
        return it->second;
    }

    // Default: ABORT for any unconfigured failure type
    return RecoveryPolicy{RecoveryStrategy::ABORT, 0, 1, RecoveryStrategy::ABORT};
}

// ============================================================================
// Policy Loading
// ============================================================================

void RecoveryHandler::loadPolicies() {
    // Start with hardcoded defaults: ABORT for all failure types
    // This matches current behavior where all failures lead to RECOVERY_FAILED
    policies_[HopResult::SLAM_FAILED] =
        RecoveryPolicy{RecoveryStrategy::ABORT, 0, 1, RecoveryStrategy::ABORT};
    policies_[HopResult::FALSE_ARRIVAL] =
        RecoveryPolicy{RecoveryStrategy::ABORT, 0, 1, RecoveryStrategy::ABORT};
    policies_[HopResult::POSITION_LOST] =
        RecoveryPolicy{RecoveryStrategy::ABORT, 0, 1, RecoveryStrategy::ABORT};
    policies_[HopResult::SLAM_INTERRUPTED] =
        RecoveryPolicy{RecoveryStrategy::ABORT, 0, 1, RecoveryStrategy::ABORT};
    policies_[HopResult::USER_INTERRUPTED] =
        RecoveryPolicy{RecoveryStrategy::ABORT, 0, 1, RecoveryStrategy::ABORT};
    policies_[HopResult::LOCALISATION_LOST] =
        RecoveryPolicy{RecoveryStrategy::ABORT, 0, 1, RecoveryStrategy::ABORT};

    // Try to load from config
    try {
        nlohmann::json recovery_json = Config::instance().getRecoveryPoliciesJson();

        if (recovery_json.empty()) {
            std::cout << "[RecoveryHandler] No recovery_policies in config, using defaults" << std::endl;
            return;
        }

        for (auto& [key, value] : recovery_json.items()) {
            // Skip JSON comment keys
            if (key.substr(0, 2) == "//") continue;

            try {
                HopResult hop_result = hopResultFromString(key);

                RecoveryPolicy policy;
                policy.primary_strategy = strategyFromString(
                    value.value("strategy", std::string("ABORT"))
                );
                policy.max_retries = value.value("max_retries", 0);
                policy.retry_backoff_sec = value.value("retry_backoff_sec", 1);
                policy.fallback_strategy = strategyFromString(
                    value.value("fallback_strategy", std::string("ABORT"))
                );

                policies_[hop_result] = policy;
            } catch (const std::exception& e) {
                std::cerr << "[RecoveryHandler] Skipping invalid policy key '"
                          << key << "': " << e.what() << std::endl;
            }
        }

        std::cout << "[RecoveryHandler] Loaded " << policies_.size()
                  << " policies from config" << std::endl;

    } catch (const std::exception& e) {
        std::cerr << "[RecoveryHandler] Failed to load config policies: " << e.what()
                  << ", using defaults" << std::endl;
    }
}

// ============================================================================
// String Conversion Helpers
// ============================================================================

RecoveryStrategy RecoveryHandler::strategyFromString(const std::string& str) {
    if (str == "RETRY_HOP") return RecoveryStrategy::RETRY_HOP;
    if (str == "BACKTRACK_TO_LAST_CONFIRMED") return RecoveryStrategy::BACKTRACK_TO_LAST_CONFIRMED;
    if (str == "BACKTRACK_TO_START") return RecoveryStrategy::BACKTRACK_TO_START;
    if (str == "BACKTRACK_THEN_RETRY") return RecoveryStrategy::BACKTRACK_THEN_RETRY;
    if (str == "BACKTRACK_THEN_REPATH") return RecoveryStrategy::BACKTRACK_THEN_REPATH;
    if (str == "BACKTRACK_THEN_RETURN_HOME") return RecoveryStrategy::BACKTRACK_THEN_RETURN_HOME;
    if (str == "REPATH") return RecoveryStrategy::REPATH;
    if (str == "ABORT") return RecoveryStrategy::ABORT;
    if (str == "RE_RELOCATE") return RecoveryStrategy::RE_RELOCATE;
    throw std::invalid_argument("Unknown recovery strategy: " + str);
}

HopResult RecoveryHandler::hopResultFromString(const std::string& str) {
    if (str == "SLAM_FAILED") return HopResult::SLAM_FAILED;
    if (str == "FALSE_ARRIVAL") return HopResult::FALSE_ARRIVAL;
    if (str == "POSITION_LOST") return HopResult::POSITION_LOST;
    if (str == "SLAM_INTERRUPTED") return HopResult::SLAM_INTERRUPTED;
    if (str == "USER_INTERRUPTED") return HopResult::USER_INTERRUPTED;
    if (str == "LOCALISATION_LOST") return HopResult::LOCALISATION_LOST;
    throw std::invalid_argument("Unknown HopResult: " + str);
}

} // namespace navigation
