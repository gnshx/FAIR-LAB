/** @type {import('tailwindcss').Config} */
// Every colour is a semantic token backed by a CSS variable in src/index.css,
// so the palette lives in one place and opacity modifiers (bg-accent/10) work.
const v = name => `rgb(var(--${name}) / <alpha-value>)`;

export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      fontFamily: {
        sans: ['"IBM Plex Sans"', 'system-ui', 'sans-serif'],
        display: ['"IBM Plex Sans"', 'system-ui', 'sans-serif'],
        mono: ['"IBM Plex Mono"', 'ui-monospace', 'monospace']
      },
      colors: {
        paper: v('paper'),        // page background
        surface: v('surface'),    // cards, inputs
        sunk: v('sunk'),          // recessed fills, table headers, hover
        ink: { DEFAULT: v('ink'), 2: v('ink-2'), 3: v('ink-3'), 4: v('ink-4') },
        line: { DEFAULT: v('line'), strong: v('line-strong') },
        accent: { DEFAULT: v('accent'), strong: v('accent-strong'), soft: v('accent-soft'), line: v('accent-line') },
        ok: { DEFAULT: v('ok'), strong: v('ok-strong'), soft: v('ok-soft'), line: v('ok-line') },
        warn: { DEFAULT: v('warn'), strong: v('warn-strong'), soft: v('warn-soft'), line: v('warn-line') },
        bad: { DEFAULT: v('bad'), soft: v('bad-soft'), line: v('bad-line') },
        night: { DEFAULT: v('night'), 2: v('night-2') }
      },
      borderRadius: {
        // A hierarchy instead of one radius everywhere: controls 6, cards 10, sheets 14.
        lg: '6px', xl: '8px', '2xl': '10px', '3xl': '14px'
      },
      boxShadow: {
        sm: '0 1px 0 rgb(var(--line) / 0.6)',
        DEFAULT: '0 1px 0 rgb(var(--line) / 0.8)',
        md: '0 2px 6px rgb(var(--ink) / 0.06)',
        lg: '0 8px 24px rgb(var(--ink) / 0.10)',
        xl: '0 12px 32px rgb(var(--ink) / 0.12)',
        '2xl': '0 16px 40px rgb(var(--ink) / 0.14)',
        card: 'none',
        'card-hover': '0 2px 6px rgb(var(--ink) / 0.06)',
        brand: 'none'
      }
    }
  },
  plugins: []
};
