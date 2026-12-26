/**
 * @file path_finder.cpp
 * @brief Implementation of pathfinding algorithms
 */

#include "navigation/path_finder.hpp"
#include <iostream>
#include <cmath>
#include <limits>
#include <queue>
#include <unordered_map>

namespace navigation {

std::vector<int> PathFinder::findPathBFS(const std::map<int, GraphNode>& graph,
                                          int startId,
                                          int goalId) {
    std::cout << "\033[36m[BFS] Finding shortest path from node " << startId
              << " to " << goalId << "\033[0m\n";

    // Check if nodes exist
    if (graph.find(startId) == graph.end()) {
        std::cout << "\033[31m[BFS] Start node " << startId
                  << " not found in graph\033[0m\n";
        return {};
    }
    if (graph.find(goalId) == graph.end()) {
        std::cout << "\033[31m[BFS] Goal node " << goalId
                  << " not found in graph\033[0m\n";
        return {};
    }

    // Special case: start is goal
    if (startId == goalId) {
        std::cout << "\033[32m[BFS] Start is goal: [" << startId << "]\033[0m\n";
        return {startId};
    }

    // BFS data structures
    std::queue<int> queue;
    std::unordered_set<int> visited;
    std::unordered_map<int, int> parent;  // Track parent for path reconstruction

    // Initialize BFS
    queue.push(startId);
    visited.insert(startId);
    parent[startId] = -1;  // Start node has no parent

    // BFS traversal
    while (!queue.empty()) {
        int currentId = queue.front();
        queue.pop();

        // Check if we reached the goal
        if (currentId == goalId) {
            // Reconstruct path by backtracking through parents
            std::vector<int> path;
            int node = goalId;
            while (node != -1) {
                path.push_back(node);
                node = parent[node];
            }
            std::reverse(path.begin(), path.end());

            // Print result
            std::cout << "\033[32m[BFS] Shortest path found: ";
            for (size_t i = 0; i < path.size(); ++i) {
                std::cout << path[i];
                if (i < path.size() - 1) std::cout << " -> ";
            }
            std::cout << " (length: " << path.size() << ")\033[0m\n";
            return path;
        }

        // Explore neighbors
        auto it = graph.find(currentId);
        if (it != graph.end()) {
            const GraphNode& currentNode = it->second;
            for (int neighborId : currentNode.neighbors) {
                if (visited.find(neighborId) == visited.end()) {
                    visited.insert(neighborId);
                    parent[neighborId] = currentId;
                    queue.push(neighborId);
                }
            }
        }
    }

    // No path found
    std::cout << "\033[31m[BFS] No path found between nodes "
              << startId << " and " << goalId << "\033[0m\n";
    return {};
}

std::unordered_set<int> PathFinder::reachableFrom(const std::map<int, GraphNode>& graph,
                                                   int startId) {
    // Deliberately silent: callers use this for bulk checks where per-node
    // logging would drown out everything else.
    std::unordered_set<int> visited;

    if (graph.find(startId) == graph.end()) {
        return visited;
    }

    std::queue<int> queue;
    queue.push(startId);
    visited.insert(startId);

    while (!queue.empty()) {
        int currentId = queue.front();
        queue.pop();

        auto it = graph.find(currentId);
        if (it == graph.end()) {
            continue;
        }
        for (int neighborId : it->second.neighbors) {
            // Skip dangling references: a node deleted from the graph can still
            // be listed as a neighbour, and it is not reachable - it is gone.
            if (graph.find(neighborId) == graph.end()) {
                continue;
            }
            if (visited.find(neighborId) == visited.end()) {
                visited.insert(neighborId);
                queue.push(neighborId);
            }
        }
    }

    return visited;
}

std::pair<int, int> PathFinder::makeEdge(int a, int b) {
    return std::make_pair(std::min(a, b), std::max(a, b));
}

std::vector<int> PathFinder::findPathBFS(const std::map<int, GraphNode>& graph,
                                          int startId,
                                          int goalId,
                                          const ExcludedEdges& excludedEdges) {
    std::cout << "\033[36m[BFS] Finding shortest path from node " << startId
              << " to " << goalId << " (excluding " << excludedEdges.size()
              << " edges)\033[0m\n";

    // Check if nodes exist
    if (graph.find(startId) == graph.end()) {
        std::cout << "\033[31m[BFS] Start node " << startId
                  << " not found in graph\033[0m\n";
        return {};
    }
    if (graph.find(goalId) == graph.end()) {
        std::cout << "\033[31m[BFS] Goal node " << goalId
                  << " not found in graph\033[0m\n";
        return {};
    }

    // Special case: start is goal
    if (startId == goalId) {
        std::cout << "\033[32m[BFS] Start is goal: [" << startId << "]\033[0m\n";
        return {startId};
    }

    // BFS data structures
    std::queue<int> queue;
    std::unordered_set<int> visited;
    std::unordered_map<int, int> parent;  // Track parent for path reconstruction

    // Initialize BFS
    queue.push(startId);
    visited.insert(startId);
    parent[startId] = -1;  // Start node has no parent

    // BFS traversal
    while (!queue.empty()) {
        int currentId = queue.front();
        queue.pop();

        // Check if we reached the goal
        if (currentId == goalId) {
            // Reconstruct path by backtracking through parents
            std::vector<int> path;
            int node = goalId;
            while (node != -1) {
                path.push_back(node);
                node = parent[node];
            }
            std::reverse(path.begin(), path.end());

            // Print result
            std::cout << "\033[32m[BFS] Shortest path found: ";
            for (size_t i = 0; i < path.size(); ++i) {
                std::cout << path[i];
                if (i < path.size() - 1) std::cout << " -> ";
            }
            std::cout << " (length: " << path.size() << ")\033[0m\n";
            return path;
        }

        // Explore neighbors
        auto it = graph.find(currentId);
        if (it != graph.end()) {
            const GraphNode& currentNode = it->second;
            for (int neighborId : currentNode.neighbors) {
                // Check if this edge is excluded (bidirectional check via normalized form)
                auto edge = makeEdge(currentId, neighborId);
                if (excludedEdges.find(edge) != excludedEdges.end()) {
                    continue;  // Skip this blocked edge
                }

                if (visited.find(neighborId) == visited.end()) {
                    visited.insert(neighborId);
                    parent[neighborId] = currentId;
                    queue.push(neighborId);
                }
            }
        }
    }

    // No path found
    std::cout << "\033[31m[BFS] No path found between nodes "
              << startId << " and " << goalId << " (with edge exclusions)\033[0m\n";
    return {};
}

int PathFinder::findNearestNode(const std::map<int, GraphNode>& graph,
                                 float x, float y, float z) {
    if (graph.empty()) return -1;

    int nearestId = -1;
    float minDist = std::numeric_limits<float>::max();

    for (const auto& [id, node] : graph) {
        float dist = distance(x, y, z, node.x, node.y, node.z);
        if (dist < minDist) {
            minDist = dist;
            nearestId = id;
        }
    }

    return nearestId;
}

float PathFinder::distance(float x1, float y1, float z1,
                           float x2, float y2, float z2) {
    float dx = x2 - x1;
    float dy = y2 - y1;
    float dz = z2 - z1;
    return std::sqrt(dx*dx + dy*dy + dz*dz);
}

std::array<float, 4> PathFinder::calculateDirectionQuaternion(
    float from_x, float from_y,
    float to_x, float to_y) {

    // Calculate direction vector (XY-plane only)
    float dx = to_x - from_x;
    float dy = to_y - from_y;

    // Handle case where points are at same XY position
    float dist_xy = std::sqrt(dx*dx + dy*dy);
    if (dist_xy < 1e-6f) {
        // Return identity quaternion (no rotation)
        return {0.0f, 0.0f, 0.0f, 1.0f};
    }

    // Compute yaw angle (rotation around Z-axis)
    float yaw = std::atan2(dy, dx);

    // Convert to quaternion (rotation around Z-axis only)
    // Quaternion for Z-axis rotation: q = [0, 0, sin(θ/2), cos(θ/2)]
    float half_yaw = yaw / 2.0f;
    return {
        0.0f,                   // q_x (no roll)
        0.0f,                   // q_y (no pitch)
        std::sin(half_yaw),     // q_z
        std::cos(half_yaw)      // q_w
    };
}

std::array<float, 4> PathFinder::rotateQuaternionByYaw(
    float q_x, float q_y, float q_z, float q_w,
    float yaw_radians) {

    // Create yaw rotation quaternion (pure Z-axis rotation)
    // q_yaw = {0, 0, sin(yaw/2), cos(yaw/2)}
    float half_yaw = yaw_radians / 2.0f;
    float yaw_qz = std::sin(half_yaw);
    float yaw_qw = std::cos(half_yaw);

    // Quaternion multiplication: q_result = q_input * q_yaw
    // Hamilton product formula:
    // (a + bi + cj + dk) * (e + fi + gj + hk)
    // where q_input = (w, x, y, z) and q_yaw = (yaw_qw, 0, 0, yaw_qz)
    //
    // For q_yaw with only z and w components (pure yaw rotation):
    // result_x = q_x * yaw_qw + q_y * yaw_qz
    // result_y = q_y * yaw_qw - q_x * yaw_qz
    // result_z = q_z * yaw_qw + q_w * yaw_qz
    // result_w = q_w * yaw_qw - q_z * yaw_qz

    float result_x = q_x * yaw_qw + q_y * yaw_qz;
    float result_y = q_y * yaw_qw - q_x * yaw_qz;
    float result_z = q_z * yaw_qw + q_w * yaw_qz;
    float result_w = q_w * yaw_qw - q_z * yaw_qz;

    return {result_x, result_y, result_z, result_w};
}

} // namespace navigation
