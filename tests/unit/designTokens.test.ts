import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const PUBLIC_DIR = path.resolve(process.cwd(), 'public');

function readPublic(filename: string): string {
  return fs.readFileSync(path.join(PUBLIC_DIR, filename), 'utf8');
}

describe('3-layer design token architecture', () => {
  it('defines primitive, semantic (light + dark), and component layers in design-tokens.json', () => {
    const tokens = JSON.parse(readPublic('design-tokens.json')) as Record<string, unknown>;

    expect(tokens.primitive).toBeDefined();
    expect(tokens.semantic).toBeDefined();
    expect(tokens.component).toBeDefined();

    const semantic = tokens.semantic as Record<string, Record<string, unknown>>;
    expect(semantic.light).toBeDefined();
    expect(semantic.dark).toBeDefined();
    expect(Object.keys(semantic.dark).sort()).toEqual(Object.keys(semantic.light).sort());
  });

  it('loads tokens.css before styles.css in index.html and exposes the theme toggle', () => {
    const html = readPublic('index.html');
    const tokensIdx = html.indexOf('./tokens.css');
    const stylesIdx = html.indexOf('./styles.css');

    expect(tokensIdx).toBeGreaterThan(-1);
    expect(stylesIdx).toBeGreaterThan(tokensIdx);
    expect(html).toContain('id="btn-theme-toggle"');
  });

  it('contains zero hardcoded hex/rgb colors or raw 2+ digit px/rem values in styles.css and app.js', () => {
    const stylesCss = readPublic('styles.css');
    const appJs = readPublic('app.js');

    const hexRegex = /#([0-9A-Fa-f]{3}){1,2}\b/g;
    const rgbRegex = /rgb\s*\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*\)/gi;
    const pxRegex = /:\s*(\d{2,})px/g;
    const remRegex = /:\s*\d+\.?\d*rem/g;

    expect(stylesCss.match(hexRegex)).toBeNull();
    expect(stylesCss.match(rgbRegex)).toBeNull();
    expect(stylesCss.match(pxRegex)).toBeNull();
    expect(stylesCss.match(remRegex)).toBeNull();

    expect(appJs.match(hexRegex)).toBeNull();
    expect(appJs.match(rgbRegex)).toBeNull();
  });

  it('resolves every CSS custom property referenced in styles.css and app.js against tokens.css', () => {
    const tokensCss = readPublic('tokens.css');
    const stylesCss = readPublic('styles.css');
    const appJs = readPublic('app.js');

    expect(tokensCss).toContain('[data-theme="dark"]');

    const defined = new Set<string>();
    for (const match of tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi)) {
      defined.add(match[1]);
    }

    const missing: string[] = [];
    for (const source of [stylesCss, appJs]) {
      for (const match of source.matchAll(/var\(\s*(--[a-z0-9-]+)\s*\)/gi)) {
        if (!defined.has(match[1])) {
          missing.push(match[1]);
        }
      }
    }

    expect(missing).toEqual([]);
  });
});
