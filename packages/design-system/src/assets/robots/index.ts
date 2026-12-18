/**
 * Robot model images by model code (F-10; robot-images.md). Each robot of a
 * model shows its model's image; a code with none shows the neutral
 * silhouette. Unitree's copyright: see README.md in this folder before
 * shipping.
 */
import a2 from "./unitree-a2.webp";
import g1 from "./unitree-g1.webp";
import go2w from "./unitree-go2-w.png";

const IMAGES: Record<string, { src: string; alt: string }> = {
  "A2-W": { src: a2, alt: "Unitree A2 quadruped" },
  G1: { src: g1, alt: "Unitree G1 humanoid" },
  "GO2-W": { src: go2w, alt: "Unitree Go2-W wheeled quadruped" },
};

/** The image of a robot model, by its code; undefined when the model has none. */
export function robotModelImage(code: string): { src: string; alt: string } | undefined {
  return IMAGES[code.toUpperCase()];
}
