// Stub header for the BFS oracle (F-16 plan item 17). The inputs hold only
// docs/inputs/edge-navigation/src/src/navigation/path_finder.cpp; this header
// declares what that file uses, so it compiles unmodified. Only these
// declarations are re-implemented; the edge team is asked for the real header.
#pragma once
#include <algorithm>
#include <array>
#include <map>
#include <set>
#include <unordered_set>
#include <utility>
#include <vector>

namespace navigation {

struct GraphNode {
    std::vector<int> neighbors;
    float x = 0.0f;
    float y = 0.0f;
    float z = 0.0f;
};

using ExcludedEdges = std::set<std::pair<int, int>>;

class PathFinder {
public:
    static std::vector<int> findPathBFS(const std::map<int, GraphNode>& graph, int startId,
                                        int goalId);
    static std::unordered_set<int> reachableFrom(const std::map<int, GraphNode>& graph,
                                                 int startId);
    static std::pair<int, int> makeEdge(int a, int b);
    static std::vector<int> findPathBFS(const std::map<int, GraphNode>& graph, int startId,
                                        int goalId, const ExcludedEdges& excludedEdges);
    static int findNearestNode(const std::map<int, GraphNode>& graph, float x, float y,
                               float z);
    static float distance(float x1, float y1, float z1, float x2, float y2, float z2);
    static std::array<float, 4> calculateDirectionQuaternion(float from_x, float from_y,
                                                             float to_x, float to_y);
    static std::array<float, 4> rotateQuaternionByYaw(float q_x, float q_y, float q_z,
                                                      float q_w, float yaw_radians);
};

}  // namespace navigation
