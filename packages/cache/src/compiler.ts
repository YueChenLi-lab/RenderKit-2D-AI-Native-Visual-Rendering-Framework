import { auditLayout, type AuditOptions, type DomObservation } from '../../auditor/src/audit.js';
import { layoutDeck } from '../../core/src/index.js';
import type { LayoutDeck } from '../../core/src/types.js';
import { renderPptx } from '../../renderer-pptx/src/index.js';
import { renderDeckHtml } from '../../renderer-web/src/index.js';
import type { Deck, Slide } from '../../schema/src/index.js';
import { RenderCache, sha256 } from './index.js';

function resourceKeys(slide: Slide) {
  return slide.blocks.flatMap(block => block.type === 'image' ? [sha256(block.src)] : []);
}

// Known independent TeX commands. Stateful or unknown commands use the full PPTX conversion path.
const independentCommands = new Set(['frac', 'sum', 'sqrt', 'cdot', 'times', 'left', 'right', 'ge', 'le', 'alpha', 'beta', 'lambda', 'theta', 'mathbb', 'mathrm', 'text']);

export class IncrementalCompiler {
  readonly cache?: RenderCache;

  constructor(directory?: string) { if (directory) this.cache = new RenderCache(directory); }

  layout(deck: Deck): LayoutDeck {
    const cache = this.cache;
    return layoutDeck(deck, cache && ((dependencies, compute) => cache.get('layout', [deck.id, dependencies.slide.id], {
      ...dependencies, resources: resourceKeys(dependencies.slide),
    }, compute)));
  }

  html(layout: LayoutDeck): string {
    const cache = this.cache;
    return renderDeckHtml(layout, cache && ((slide, compute) => cache.get('html', [layout.deck.id, slide.id], {
      theme: layout.theme, render: layout.deck.render, resources: resourceKeys(slide.source), layout: slide,
    }, compute)));
  }

  pptx(layout: LayoutDeck, outputPath: string) {
    const cache = this.cache;
    if (!cache) return renderPptx(layout, outputPath);
    const safeFormulas = layout.slides.every(slide => slide.source.blocks.every(block => block.type !== 'formula' ||
      [...block.latex.matchAll(/\\([A-Za-z]+)/g)].every(match => independentCommands.has(match[1]))));
    if (!safeFormulas) cache.bypass('pptx-formula', 'unknown-formula-dependencies');
    return renderPptx(layout, outputPath, {
      formula: safeFormulas ? (latex, color, compute) => cache.get('pptx-formula', [latex, color], { latex, color }, compute) : undefined,
      image: (src, compute) => cache.get('pptx-image', sha256(src), { resources: sha256(src) }, compute),
    });
  }

  audit(layout: LayoutDeck, observations?: DomObservation[], options: AuditOptions = {}) {
    const cache = this.cache;
    if (observations) cache?.bypass('audit', 'live-browser-observations');
    return auditLayout(layout, observations, options, cache && ((slide, compute) => cache.get('audit', [layout.deck.id, slide.id], {
      options, theme: layout.theme, render: layout.deck.render, resources: resourceKeys(slide.source), layout: slide,
    }, compute)));
  }
}
