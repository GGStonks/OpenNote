/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  // `dark:` follows the theme, but on a glass bar the canvas draws (services/nativeGlass.ts) the
  // labels' own shade, each button's (`data-shade`) before the bar's (`data-labels`); the menus
  // opened from the bar are panels in the theme's colours again.
  darkMode: ['variant', [
    '&:is(.dark *):not([data-labels], [data-labels] *:not(.glass-panel, .glass-panel *))',
    '&:is([data-labels="light"], [data-labels="light"] *):not(.glass-panel, .glass-panel *, [data-shade], [data-shade] *)',
    '&:is([data-shade="light"], [data-shade="light"] *)',
  ]],
  theme: {
    extend: {
      // Panels drawn with bg-white take the theme's lightest surface (cream in Sepia).
      backgroundColor: {
        white: 'rgb(var(--ui-white) / <alpha-value>)',
      },
      // Softer corners, each nested one concentric with the panel round it.
      borderRadius: { lg: '10px', xl: '14px', '2xl': '20px', '3xl': '28px' },
      colors: {
        // Apple's blue and red (HIG, Color), with steps that carry text: white on 600 is 5.4:1,
        // 600 on the light grouped background 4.8:1, 400 on the dark panels 4.9:1 or more.
        blue: {
          50: '#EBF5FF', 100: '#D6EBFF', 200: '#ADD6FF', 300: '#7CC0FF', 400: '#409CFF', 500: '#0088FF',
          600: '#0067D6', 700: '#0058B8', 800: '#004A99', 900: '#003A78', 950: '#00264F',
        },
        red: {
          50: '#FFECEB', 100: '#FFD9D8', 200: '#FFB3B2', 300: '#FF8C8B', 400: '#FF6165', 500: '#FF383C',
          600: '#D9262E', 700: '#B31B23', 800: '#8C141B', 900: '#660E13', 950: '#3D080B',
        },
        // Theme-driven (src/theme.ts): the gray scale and the UI surfaces.
        gray: {
          50: 'rgb(var(--g-50) / <alpha-value>)',
          100: 'rgb(var(--g-100) / <alpha-value>)',
          200: 'rgb(var(--g-200) / <alpha-value>)',
          300: 'rgb(var(--g-300) / <alpha-value>)',
          400: 'rgb(var(--g-400) / <alpha-value>)',
          500: 'rgb(var(--g-500) / <alpha-value>)',
          600: 'rgb(var(--g-600) / <alpha-value>)',
          700: 'rgb(var(--g-700) / <alpha-value>)',
          800: 'rgb(var(--g-800) / <alpha-value>)',
          900: 'rgb(var(--g-900) / <alpha-value>)',
          950: 'rgb(var(--g-950) / <alpha-value>)',
        },
        ui: {
          app: 'rgb(var(--ui-app) / <alpha-value>)',
          desk: 'rgb(var(--ui-desk) / <alpha-value>)',
          card: 'rgb(var(--ui-card) / <alpha-value>)',
          side: 'rgb(var(--ui-side) / <alpha-value>)',
          panel: 'rgb(var(--ui-panel) / <alpha-value>)',
          raised: 'rgb(var(--ui-raised) / <alpha-value>)',
          high: 'rgb(var(--ui-high) / <alpha-value>)',
          bar: 'rgb(var(--ui-bar) / <alpha-value>)',
        },
        notability: {
          blue: '#1A73E8',
          dark: '#1C1C1E',
          toolbar: '#F2F2F7',
          paper: '#FFFFFF',
          cream: '#FDFBF7',
          darkpaper: '#18181B',
          grid: '#E2E8F0',
        }
      }
    },
  },
  plugins: [],
}
