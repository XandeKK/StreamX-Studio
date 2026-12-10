/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  darkMode: 'class',
  theme: {
    extend: {
      fontFamily: {
        display: ['"Plus Jakarta Sans"', 'system-ui', 'sans-serif'],
        sans: ['"DM Sans"', 'system-ui', 'sans-serif'],
        mono: ['"JetBrains Mono"', 'ui-monospace', 'SFMono-Regular', 'monospace'],
      },
      colors: {
        canvas: '#090c11',
        surface: '#10151d',
        elevated: '#161d27',
        line: '#222c3a',
        accent: '#00d4b8',
        signal: '#f43f5e',
        amberline: '#f59e0b',
      },
    },
  },
  plugins: [],
}
