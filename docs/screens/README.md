# Key screens

Reference designs for the console, each in the dark and the light theme. Build to these, using the design-system components and tokens. Sample robots, sites, names and values are illustrative: some cards show Unitree B2 or Go2 as placeholder models, while the fleet in the design is A2 (inspection) and G1 (Meet & Greet).

| # | Screen | Dark | Light | Backlog |
| --- | --- | --- | --- | --- |
| 01 | Fleet overview | `01-fleet-overview-dark.png` | `01-fleet-overview-light.png` | F-10 |
| 02 | Robot dashboard (inspection, Q-07) | `02-robot-dashboard-dark.png` | `02-robot-dashboard-light.png` | F-10 |
| 03 | Live map (2D occupancy) | `03-live-map-dark.png` | `03-live-map-light.png` | F-14 |
| 04 | Route planner (Route A) | `04-route-planner-dark.png` | `04-route-planner-light.png` | F-17 |
| 05 | Mission report (Route A) | `05-mission-report-dark.png` | `05-mission-report-light.png` | F-23 |
| 06 | Meet & Greet live route (H-02) | `06-meet-and-greet-live-route-dark.png` | `06-meet-and-greet-live-route-light.png` | F-27 |
| 07 | Super admin sensor catalogue | `07-admin-sensor-catalogue-dark.png` | `07-admin-sensor-catalogue-light.png` | F-11, F-28 |

`source/` holds the same screens as static HTML (initial state, side menu expanded). Use it for exact structure, spacing and token use; it is a mockup, not production code. Its navigation links (`Main.dc.html`, `LiveMap.dc.html`, `Robot-Q07.dc.html` and similar) point to files from the original design tool and are dead; ignore them. The screenshots were rendered at 1440 px wide; fonts load from Google Fonts in the mockups, but the product self-hosts Roboto.

Not shown but required: the map editor (F-15), the collapsed side menu state (F-02), alarm list (F-22), inspections list (F-23), users, roles and sites (F-31), integrations (credentials, export profiles, webhooks; F-24–F-26). Design them with EGM using the same components.
