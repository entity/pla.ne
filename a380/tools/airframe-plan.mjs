// @ts-check
// The site builder runs this inside a temporary copy of the figure. Use the
// page's own compiler, including the CSS cascade and the modules' vary classes.
// There is no build-time copy of the drawing rules to keep in sync with it.

/**
 * Record the airframe at both widths. Each part is a sequence of triples
 * [drawing template, moving role, static shape]. The page supplies live
 * alpha functions, paths for its painter and the current pose on each mount.
 * @param {SVGElement} svg
 * @param {any[]} runs
 * @param {object} fades
 * @param {Function} compile
 * @param {object} probe
 */
export function airframePlan(svg, runs, fades, compile, probe) {
  const vary = Object.fromEntries(Object.keys(fades).map((name) => [name, name]));
  const unsupported = new Set();
  const nodes = Array.from(svg.querySelectorAll(".iso-parts > [data-p]"));
  const library = () => {
    const values = [];
    const keys = new Map();
    const add = (value) => {
      const key = JSON.stringify(value);
      if (!keys.has(key)) {
        keys.set(key, values.length);
        values.push(value);
      }
      return keys.get(key);
    };
    return { values, add };
  };
  const styles = library();
  const templates = library();
  const shapes = library();
  class Shape {
    id = -1;
    constructor(d) {
      if (d) this.id = shapes.add(d);
    }
    arc(...args) { this.id = shapes.add(["arc", args]); }
    ellipse(...args) { this.id = shapes.add(["ellipse", args]); }
    rect(...args) { this.id = shapes.add(["rect", args]); }
    roundRect(...args) { this.id = shapes.add(["roundRect", args]); }
  }
  const record = () => {
    const parts = {};
    for (const node of nodes) {
      const index = Number(node.getAttribute("data-p"));
      const row = [];
      for (const op of compile(node, runs[index], probe, unsupported, vary, Shape)) {
        const { path, r, style, prog, last, rampKey, baseWidth, ...drawing } = op;
        const { cs, opacity, ...ink } = style;
        const template = templates.add({ ...drawing, style: styles.add(ink) });
        row.push(template, r, path?.id ?? -1);
      }
      parts[index] = row;
    }
    if (unsupported.size) throw new Error("Unsupported airframe shapes: " + [...unsupported].join(", "));
    return parts;
  };
  const media = "(max-width:599px)";
  if (!nodes.length || !window.frameElement || matchMedia(media).matches) throw new Error("Expected a wide airframe");
  const parts = record();
  // Only the wing and tail rivets change at this breakpoint. Read the actual
  // media rules twice and store only the parts that differed.
  window.frameElement.setAttribute("width", "390");
  if (!matchMedia(media).matches) throw new Error("Could not measure the narrow airframe");
  const small = record();
  for (const key in small) if (JSON.stringify(small[key]) === JSON.stringify(parts[key])) delete small[key];
  const hubs = Array.from(svg.querySelectorAll(".a3-hub[data-hub]"), (el) => el.getAttribute("data-hub"));
  const spins = [...new Set(Array.from(svg.querySelectorAll("[data-spin]"), (el) => el.getAttribute("data-spin")))];
  // Keep the markup after module setup (including the cockpit fade classes)
  // for SVG export and forced colours. Share static paths with the drawing.
  const markup = svg.innerHTML.replace(/ d="([^"]+)"/g, (_, d) => ' d="' + shapes.add(d) + '"');
  return { markup, styles: styles.values, templates: templates.values, shapes: shapes.values, parts, media, small, hubs, spins };
}
