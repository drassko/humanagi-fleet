/**
 * @file graph_identity.hpp
 * @brief Stable identity header carried by a pose-graph file
 *
 * A pose-graph file is `{"graph": [...]}` plus a small set of sibling keys that
 * identify *which* graph and *which* map it is:
 *
 * @code
 * {
 *   "graph_id":     "8f2a1c40-6b3e-4d19-9a77-0c51e2d4b8a1",
 *   "graph_name":   "route_a",
 *   "map_id":       "3e91b7d2-5a44-4c08-b6f1-9d2e7a05c3fb",
 *   "map_name":     "Klivanos plant",
 *   "next_node_id": 39,
 *   "graph":        [ ... ]
 * }
 * @endcode
 *
 * The platform keys measurements on `(graph_id, node_id)`, so an id is minted
 * once and **never** regenerated. `next_node_id` is ours rather than the
 * platform's: it is what stops a node id from being handed out twice for two
 * different physical places after a node is deleted in the web editor.
 *
 * Header-only and dependency-free on purpose - the `slam_pose` tool includes it
 * without linking `graph_loader.cpp`.
 *
 * @note Every key here is optional. An absent value means "unknown", never
 *       "empty": readers keep what they already hold rather than blanking it,
 *       and writers must never emit a placeholder.
 */

#ifndef GRAPH_IDENTITY_HPP
#define GRAPH_IDENTITY_HPP

#include <algorithm>
#include <nlohmann/json.hpp>
#include <string>

namespace navigation {

/**
 * @struct GraphIdentity
 * @brief The identity sibling keys of a pose-graph document
 *
 * Default-constructed means "nothing known", which is a valid state: graphs
 * created before this header existed carry none of these keys.
 */
struct GraphIdentity {
    std::string graph_id;    ///< UUID of this pose graph; minted once, never regenerated
    std::string graph_name;  ///< Operator-facing graph name (defaults to the file stem)
    std::string map_id;      ///< UUID of the map this graph was built on
    std::string map_name;    ///< Operator-facing map name
    int next_node_id = -1;   ///< Next node id to hand out; -1 means "not recorded"

    /**
     * @brief True when no identity key is known
     */
    bool empty() const {
        return graph_id.empty() && graph_name.empty() && map_id.empty() &&
               map_name.empty() && next_node_id < 0;
    }
};

/**
 * @brief Parse the identity keys out of a pose-graph document
 * @param doc Parsed pose-graph JSON (the whole document, not the "graph" array)
 * @param out Filled with whatever is present; untouched fields keep their value
 *
 * Silently ignores keys of the wrong type - a malformed header must never stop a
 * graph from loading, since the nodes are the part navigation actually needs.
 */
inline void readIdentity(const nlohmann::json& doc, GraphIdentity& out) {
    if (!doc.is_object()) {
        return;
    }

    auto readString = [&doc](const char* key, std::string& dest) {
        auto it = doc.find(key);
        if (it != doc.end() && it->is_string()) {
            dest = it->get<std::string>();
        }
    };

    readString("graph_id", out.graph_id);
    readString("graph_name", out.graph_name);
    readString("map_id", out.map_id);
    readString("map_name", out.map_name);

    auto it = doc.find("next_node_id");
    if (it != doc.end() && it->is_number_integer()) {
        const int value = it->get<int>();
        if (value >= 0) {
            out.next_node_id = value;
        }
    }
}

/**
 * @brief Write the identity keys into a pose-graph document
 * @param doc Document to stamp (modified in place; other keys are left alone)
 * @param identity Values to write
 *
 * Only known values are emitted: an empty string or a negative `next_node_id`
 * leaves the key absent rather than writing `""` or `-1`. An already-present key
 * whose new value is unknown is left exactly as it was, so a partial writer can
 * never erase an id it does not happen to know about.
 */
inline void applyIdentity(nlohmann::json& doc, const GraphIdentity& identity) {
    if (!identity.graph_id.empty())   doc["graph_id"]   = identity.graph_id;
    if (!identity.graph_name.empty()) doc["graph_name"] = identity.graph_name;
    if (!identity.map_id.empty())     doc["map_id"]     = identity.map_id;
    if (!identity.map_name.empty())   doc["map_name"]   = identity.map_name;
    if (identity.next_node_id >= 0)   doc["next_node_id"] = identity.next_node_id;
}

/**
 * @brief Decide which node id to hand out next
 * @param identity Identity parsed from the file (may carry no next_node_id)
 * @param max_existing_id Highest id present in the graph, or -1 if the graph is empty
 * @return The id the next captured node should take
 *
 * The counter never rewinds: deleting the highest-numbered node in the web editor
 * lowers `max_existing_id`, but the persisted `next_node_id` holds the line, so
 * that id is never handed to a different physical place.
 */
inline int seedNextNodeId(const GraphIdentity& identity, int max_existing_id) {
    return std::max(identity.next_node_id, max_existing_id + 1);
}

} // namespace navigation

#endif // GRAPH_IDENTITY_HPP
