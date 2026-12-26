/**
 * @file edge_settings.hpp
 * @brief Per-edge navigation settings carried by a pose-graph file (blind edges, edge speed)
 *
 * A pose-graph file may carry a top-level `edge_settings` array beside `graph`:
 *
 * @code
 * {
 *   "graph": [ ... ],
 *   "edge_settings": [
 *     { "nodes": [4, 5], "blind": true, "speed": 0.3 },
 *     { "nodes": [7, 8], "speed": 0.8 }
 *   ]
 * }
 * @endcode
 *
 * An entry applies to both directions of the edge. `blind` sends every hop over
 * the edge as an 1102 (navigate to pose) with `mode: 3` (avoidance off) instead of
 * `default_navigation_mode`; `speed` replaces `default_navigation_speed` for it.
 * Both are optional. Design: `docs/BLIND_EDGES_PLAN.md`.
 *
 * **Nothing on PC2 stops for an obstacle on a blind edge** (SLAM_RE_15 §3), and
 * mode 3 is not in Unitree's guide, which documents only `"mode":1`.
 *
 * The array lives at the top level, not in the node objects, because `slam_pose`
 * rebuilds every node through GraphNode::toJson() when it saves, while every
 * writer of a graph file preserves the sibling keys of `graph`.
 *
 * A bad entry never blocks a graph: it is ignored with a warning, and a bad field
 * falls back to the safe side (not blind, default speed).
 *
 * Header-only, like graph_identity.hpp.
 */

#ifndef EDGE_SETTINGS_HPP
#define EDGE_SETTINGS_HPP

#include "graph_node.hpp"
#include <algorithm>
#include <cstdio>
#include <map>
#include <nlohmann/json.hpp>
#include <optional>
#include <string>
#include <utility>
#include <vector>

namespace navigation {

/// 1102 `mode` sent on a blind edge: avoidance off (SLAM_RE_15 §3)
constexpr int BLIND_NAV_MODE = 3;

/// Lowest edge speed accepted, m/s; a lower value is clamped
constexpr float EDGE_SPEED_MIN = 0.1f;

/// Highest edge speed accepted, m/s; a higher value is clamped
constexpr float EDGE_SPEED_MAX = 1.0f;

/// The graph-file key that holds the per-edge settings
constexpr const char* EDGE_SETTINGS_KEY = "edge_settings";

/**
 * @struct EdgeSetting
 * @brief What one edge overrides; an empty setting overrides nothing
 */
struct EdgeSetting {
    bool blind = false;          ///< Hops over this edge use 1102 mode 3 (avoidance off)
    std::optional<float> speed;  ///< Hop speed in m/s; empty means default_navigation_speed

    /**
     * @brief True when the setting changes anything
     */
    bool hasEffect() const { return blind || speed.has_value(); }
};

/**
 * @class EdgeSettings
 * @brief The settings of a graph's edges, keyed on the unordered node pair
 */
class EdgeSettings {
public:
    /**
     * @brief Look up the setting of the edge between two nodes, in either order
     * @return The setting, or nullptr when the edge has none
     */
    const EdgeSetting* find(int a, int b) const {
        auto it = map_.find(key(a, b));
        return it != map_.end() ? &it->second : nullptr;
    }

    /**
     * @brief Set an edge's setting; replaces any existing one
     */
    void set(int a, int b, const EdgeSetting& setting) { map_[key(a, b)] = setting; }

    /**
     * @brief True when an edge between the two nodes has a setting
     */
    bool contains(int a, int b) const { return map_.count(key(a, b)) > 0; }

    size_t size() const { return map_.size(); }
    bool empty() const { return map_.empty(); }
    void clear() { map_.clear(); }

    /**
     * @brief Number of blind edges
     */
    size_t blindCount() const {
        return static_cast<size_t>(std::count_if(map_.begin(), map_.end(),
            [](const auto& entry) { return entry.second.blind; }));
    }

private:
    static std::pair<int, int> key(int a, int b) { return {std::min(a, b), std::max(a, b)}; }

    std::map<std::pair<int, int>, EdgeSetting> map_;
};

/**
 * @struct EdgeSettingsParse
 * @brief Result of parsing a graph document's `edge_settings`
 */
struct EdgeSettingsParse {
    EdgeSettings settings;              ///< The valid entries
    std::vector<std::string> warnings;  ///< One line per ignored entry or corrected field
    size_t ignored = 0;                 ///< Entries dropped entirely
    bool present = false;               ///< The document carries the key at all
};

namespace detail {

/// "edge_settings[2] (4-5)" or "edge_settings[2]" when the pair is unknown
inline std::string edgeEntryLabel(size_t index, int a = -1, int b = -1) {
    std::string label = std::string(EDGE_SETTINGS_KEY) + "[" + std::to_string(index) + "]";
    if (a >= 0 || b >= 0) {
        label += " (" + std::to_string(a) + "-" + std::to_string(b) + ")";
    }
    return label;
}

/// Speed as printed in a warning, two decimals
inline std::string formatSpeed(double v) {
    char buf[32];
    std::snprintf(buf, sizeof(buf), "%.2f", v);
    return buf;
}

/// True when either node lists the other as a neighbour
inline bool nodesConnected(const std::map<int, GraphNode>& nodes, int a, int b) {
    auto lists = [&nodes](int from, int to) {
        auto it = nodes.find(from);
        if (it == nodes.end()) {
            return false;
        }
        const auto& nb = it->second.neighbors;
        return std::find(nb.begin(), nb.end(), to) != nb.end();
    };
    return lists(a, b) || lists(b, a);
}

} // namespace detail

/**
 * @brief Parse and validate a graph document's `edge_settings`
 * @param doc The whole graph document
 * @param nodes The nodes already loaded from it, for the existence and adjacency checks
 * @return The valid settings and a warning per problem; never fails
 *
 * Ignored with a warning: an entry that isn't an object, `nodes` that isn't two
 * integers, a self-edge, an unknown node, two nodes that aren't connected, and a
 * duplicate of an earlier entry (the first wins). A `blind` that isn't a bool is
 * treated as false and a `speed` that isn't a number is dropped, each with a
 * warning; a speed outside [EDGE_SPEED_MIN, EDGE_SPEED_MAX] is clamped with a
 * warning. An entry left with no effect is dropped silently.
 */
inline EdgeSettingsParse parseEdgeSettings(const nlohmann::json& doc,
                                           const std::map<int, GraphNode>& nodes) {
    EdgeSettingsParse out;
    if (!doc.is_object() || !doc.contains(EDGE_SETTINGS_KEY)) {
        return out;
    }
    out.present = true;

    const auto& arr = doc[EDGE_SETTINGS_KEY];
    if (!arr.is_array()) {
        out.warnings.push_back(std::string(EDGE_SETTINGS_KEY) +
                               " is not an array; no edge settings applied");
        return out;
    }

    for (size_t i = 0; i < arr.size(); ++i) {
        const auto& entry = arr[i];
        auto drop = [&out](const std::string& why) {
            out.warnings.push_back(why + "; entry ignored");
            ++out.ignored;
        };

        if (!entry.is_object()) {
            drop(detail::edgeEntryLabel(i) + " is not an object");
            continue;
        }
        if (!entry.contains("nodes") || !entry["nodes"].is_array() ||
            entry["nodes"].size() != 2 ||
            !entry["nodes"][0].is_number_integer() || !entry["nodes"][1].is_number_integer()) {
            drop(detail::edgeEntryLabel(i) + ": \"nodes\" must be two node ids");
            continue;
        }

        const int a = entry["nodes"][0].get<int>();
        const int b = entry["nodes"][1].get<int>();
        const std::string label = detail::edgeEntryLabel(i, a, b);

        if (a == b) {
            drop(label + ": an edge needs two different nodes");
            continue;
        }
        if (nodes.find(a) == nodes.end() || nodes.find(b) == nodes.end()) {
            drop(label + ": node " + std::to_string(nodes.find(a) == nodes.end() ? a : b) +
                 " is not in the graph");
            continue;
        }
        if (!detail::nodesConnected(nodes, a, b)) {
            drop(label + ": the nodes are not connected");
            continue;
        }
        if (out.settings.contains(a, b)) {
            drop(label + ": duplicate, the first entry for this edge wins");
            continue;
        }

        EdgeSetting setting;
        if (entry.contains("blind")) {
            if (entry["blind"].is_boolean()) {
                setting.blind = entry["blind"].get<bool>();
            } else {
                out.warnings.push_back(label + ": \"blind\" is not true/false; treated as false");
            }
        }
        if (entry.contains("speed") && !entry["speed"].is_null()) {
            if (entry["speed"].is_number()) {
                const double v = entry["speed"].get<double>();
                const double clamped = std::clamp(v, static_cast<double>(EDGE_SPEED_MIN),
                                                  static_cast<double>(EDGE_SPEED_MAX));
                if (clamped != v) {
                    out.warnings.push_back(label + ": speed " + detail::formatSpeed(v) +
                                           " m/s is outside " + detail::formatSpeed(EDGE_SPEED_MIN) +
                                           "-" + detail::formatSpeed(EDGE_SPEED_MAX) +
                                           "; clamped to " + detail::formatSpeed(clamped));
                }
                setting.speed = static_cast<float>(clamped);
            } else {
                out.warnings.push_back(label + ": \"speed\" is not a number; default speed used");
            }
        }

        if (setting.hasEffect()) {
            out.settings.set(a, b, setting);
        }
    }

    return out;
}

/**
 * @brief Apply an edge's setting to the target of a hop over it
 * @param node Hop target, carrying the config defaults in `mode` and `speed`
 * @param setting The edge's setting, or nullptr for none
 *
 * Without a setting the node keeps the config defaults.
 */
inline void applyEdgeSetting(GraphNode& node, const EdgeSetting* setting) {
    if (setting == nullptr) {
        return;
    }
    if (setting->blind) {
        node.mode = BLIND_NAV_MODE;
    }
    if (setting->speed) {
        node.speed = *setting->speed;
    }
}

} // namespace navigation

#endif // EDGE_SETTINGS_HPP
