// The BFS oracle (F-16 plan item 17): reads a plain-text graph on stdin (one line
// per node: its id, then its neighbour ids in file order), calls the legacy
// PathFinder::findPathBFS for every ordered pair, and writes each path to stderr
// as "start goal n1 n2 ...". The .cpp prints ANSI text to stdout, so stdout is
// redirected to a null buffer.
#include <iostream>
#include <map>
#include <sstream>
#include <string>
#include <vector>

#include "navigation/path_finder.hpp"

int main() {
    std::map<int, navigation::GraphNode> graph;
    std::vector<int> ids;
    std::string line;
    while (std::getline(std::cin, line)) {
        std::istringstream in(line);
        int id;
        if (!(in >> id)) continue;
        navigation::GraphNode node;
        int n;
        while (in >> n) node.neighbors.push_back(n);
        graph[id] = node;
        ids.push_back(id);
    }
    std::ostringstream sink;
    std::streambuf* saved = std::cout.rdbuf(sink.rdbuf());
    for (int a : ids) {
        for (int b : ids) {
            std::vector<int> path = navigation::PathFinder::findPathBFS(graph, a, b);
            std::cerr << a << ' ' << b;
            for (int v : path) std::cerr << ' ' << v;
            std::cerr << '\n';
            sink.str("");
        }
    }
    std::cout.rdbuf(saved);
    return 0;
}
