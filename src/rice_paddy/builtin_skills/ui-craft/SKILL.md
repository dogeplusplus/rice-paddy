---
name: ui-craft
description: Visual hierarchy, contrast, responsive layout, and anti-AI-slop polish for frontend tasks.
roles: [implementer]
load: auto
paths: ["*.tsx", "*.jsx", "*.css", "*.scss", "*.html", "static/**", "components/**", "pages/**", "app/**"]
keywords: [ui, ux, frontend, layout, css, style, modal, button, chart, dashboard, responsive]
---
# UI Craft & Anti-Slop Polish

When modifying user-facing web interfaces:

1. **Clear visual hierarchy:** Use intentional typography scale, generous whitespace, and crisp contrast—avoid cramped cards, tiny sub-11px body text, or walls of uniform badges/tags.
2. **Real states, not placeholders:** Handle empty, loading, and error states cleanly with helpful copy; never render raw JSON dumps or broken layouts.
3. **Responsive & overflow-safe:** Verify long text wraps or truncates cleanly without clipping or horizontal overflow across desktop (`1280x800`) and narrow viewports.
4. **Semantic & accessible HTML:** Use native `<button>`, `<dialog>`, `<label>`, and keyboard focus states rather than clickable `<div>` soup.
