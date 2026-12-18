// Backdrop: the client's starfield loop under a per-section scene that
// cross-fades slowly. Falls back to a plain dark gradient without the client.

import { h } from "./dom.js";

const SCENES = {
  boot: "res:/ui/texture/classes/empireselection/backgroundimages/empireselection_selection.png",
  pilots: "res:/ui/texture/vgs/background.png",
  settings: "res:/ui/texture/classes/underconstruction/backgrounds/bg_faction_500001.png",
  market: "res:/ui/texture/classes/omegaupsell/background.png",
  alliances: "res:/ui/texture/classes/characterselection/background.png",
};

export const resUrl = (resPath) => `/${resPath.replace(/^res:\//, "res/")}`;

export const factionScene = (faction) =>
  `res:/ui/texture/classes/empireselection/backgroundimages/empireselection_${faction}.png`;

class Backdrop {
  constructor() {
    this.root = document.querySelector(".backdrop");
    this.scenes = [h("div.scene"), h("div.scene")];
    this.front = 0;
    this.current = null;
    this.clientAvailable = false;
    this.video = null;
  }

  init({ clientAvailable, reduced }) {
    this.clientAvailable = clientAvailable;
    if (clientAvailable) {
      this.video = h("video.stars", {
        muted: true,
        loop: true,
        autoplay: !reduced,
        playsInline: true,
        preload: "auto",
        src: resUrl("res:/ui/texture/classes/characterselection/empireselection/customizebg.webm"),
      });
      this.video.addEventListener("playing", () => this.video.classList.add("on"), { once: true });
    }
    this.root.append(h("div.sky"), this.video, ...this.scenes, h("div.shade"));
  }

  setReduced(reduced) {
    if (!this.video) return;
    if (reduced) this.video.pause();
    else this.video.play().catch(() => {});
  }

  // name: a SCENES key, or a res: path.
  setScene(name) {
    if (!this.clientAvailable) return;
    const resPath = SCENES[name] || name;
    if (!resPath || resPath === this.current) return;
    this.current = resPath;
    const url = resUrl(resPath);
    const image = new Image();
    image.onload = () => {
      if (this.current !== resPath) return;
      const next = this.scenes[1 - this.front];
      next.style.backgroundImage = `url("${url}")`;
      next.classList.add("on");
      this.scenes[this.front].classList.remove("on");
      this.front = 1 - this.front;
    };
    image.src = url;
  }

  refreshAccent() {}
}

export const backdrop = new Backdrop();
