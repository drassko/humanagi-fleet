# Robots

Product images of the robot models in the fleet, used by **RobotCard** and anywhere a robot model is shown (robot dashboard header, robot registration).

- `unitree-a2.webp` — Unitree A2 quadruped (inspection). Transparent cut-out, 640 × 556.
- `unitree-g1.webp` — Unitree G1 humanoid (Meet & Greet). Background removed from the product photo, 296 × 720.

**Where the files are.** Since F-10 the images are in `packages/design-system/src/assets/robots/`, one per robot model code (`A2-W`, `GO2-W`, `G1`), and RobotCard shows the one for its model; a model with none shows the neutral silhouette. The A2-W uses the A2 image (the legged A2) until an A2-W image is supplied; the Go2-W image is Unitree's Go2-W product card image (unitree.com/mobile/go2-w). The plan remains to store each image with its robot model in the robot-model catalogue (F-07) instead of the console bundle; until then the files ship with the console. Unitree's permission (team input 11) is still open.

Rules: transparent background, robot facing three-quarter left, feet on the bottom edge, no text or effects. Place on `bg-raised`; never tint or recolour.

**Source and licence.** Both images are taken from Unitree's product pages (unitree.com/A2 and unitree.com/g1) for internal design work. They are Unitree's copyright: before using them in the shipped product or marketing, get written permission or official media-kit files from Unitree.
