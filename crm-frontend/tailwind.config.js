const defaultColors = require('tailwindcss/colors');

/** @type {import('tailwindcss').Config} */
module.exports = {
    darkMode: ["class"],
    content: ["./index.html", "./src/**/*.{ts,tsx,js,jsx}"],
  theme: {
  	extend: {
  		borderRadius: {
  			lg: 'var(--radius)',
  			md: 'calc(var(--radius) - 2px)',
  			sm: 'calc(var(--radius) - 4px)',
  			'2xl': '1rem'
  		},
  		colors: {
  			background: 'hsl(var(--background))',
  			foreground: '#0f172a',
  			card: {
  				DEFAULT: 'hsl(var(--card))',
  				foreground: 'hsl(var(--card-foreground))'
  			},
  			popover: {
  				DEFAULT: 'hsl(var(--popover))',
  				foreground: 'hsl(var(--popover-foreground))'
  			},
  			primary: {
  				DEFAULT: 'hsl(var(--primary))',
  				foreground: 'hsl(var(--primary-foreground))'
  			},
  			secondary: {
  				DEFAULT: 'hsl(var(--secondary))',
  				foreground: 'hsl(var(--secondary-foreground))'
  			},
  			muted: {
  				DEFAULT: 'hsl(var(--muted))',
  				foreground: 'hsl(var(--muted-foreground))'
  			},
  			accent: {
  				DEFAULT: 'hsl(var(--accent))',
  				foreground: 'hsl(var(--accent-foreground))'
  			},
  			destructive: {
  				DEFAULT: 'hsl(var(--destructive))',
  				foreground: 'hsl(var(--destructive-foreground))'
  			},
  			border: 'hsl(var(--border))',
  			input: 'hsl(var(--input))',
  			ring: 'hsl(var(--ring))',
  			midnight: '#0f1c2e',
  			// ROOT-CAUSE FIX (Dec 2026, "missing avatar" investigation): this
  			// used to be a flat string ('#D4A017', the brand gold) which, in a
  			// Tailwind `extend`, REPLACES the entire default `orange` shade
  			// scale rather than adding to it — silently breaking every
  			// numbered orange-NNN utility (bg-orange-500, text-orange-700,
  			// border-orange-200, from-orange-500, to-orange-600, ...) across
  			// the whole app. Confirmed by inspecting the real production
  			// build output: zero orange-NNN rules existed anywhere in the
  			// generated CSS. This is what made InitialsAvatar's rotating
  			// palette (which includes 'bg-orange-500') render as a fully
  			// invisible box — no background, no visible text — for any
  			// lead whose id happened to hash to that palette slot (e.g.
  			// Amelie Frank's lead id starts with 'd', charCodeAt(0)=100,
  			// 100 % 6 === 4 -> ROTATING_PALETTE[4] === 'bg-orange-500').
  			// The same missing-CSS-rule bug silently affected every other
  			// pre-existing orange-NNN usage across the CRM (status badges,
  			// the Deals page's own solid bg-orange-500 avatar, several
  			// gradient end-stops) — not just this one component.
  			// Fix: restore the real default orange-50..950 scale, and keep
  			// the bare `orange` (no shade suffix) token — used
  			// intentionally elsewhere for brand-gold gradients like
  			// "from-orange to-amber-600" — mapped to the brand color via
  			// `DEFAULT`, so every existing bare-`orange` call site is
  			// completely unaffected by this fix.
  			orange: { ...defaultColors.orange, DEFAULT: '#D4A017' },
  			blueprint: '#1B2A4A',
  			concrete: '#1e3050',
  			chart: {
  				'1': 'hsl(var(--chart-1))',
  				'2': 'hsl(var(--chart-2))',
  				'3': 'hsl(var(--chart-3))',
  				'4': 'hsl(var(--chart-4))',
  				'5': 'hsl(var(--chart-5))'
  			},
  			sidebar: {
  				DEFAULT: 'hsl(var(--sidebar-background))',
  				foreground: 'hsl(var(--sidebar-foreground))',
  				primary: 'hsl(var(--sidebar-primary))',
  				'primary-foreground': 'hsl(var(--sidebar-primary-foreground))',
  				accent: 'hsl(var(--sidebar-accent))',
  				'accent-foreground': 'hsl(var(--sidebar-accent-foreground))',
  				border: 'hsl(var(--sidebar-border))',
  				ring: 'hsl(var(--sidebar-ring))'
  			}
  		},
  		fontFamily: {
  			sans: ['Inter', 'sans-serif'],
  			mono: ['Roboto Mono', 'monospace']
  		},
  		keyframes: {
  			'accordion-down': {
  				from: { height: '0' },
  				to: { height: 'var(--radix-accordion-content-height)' }
  			},
  			'accordion-up': {
  				from: { height: 'var(--radix-accordion-content-height)' },
  				to: { height: '0' }
  			},
  			'slide-in': {
  				from: { transform: 'translateX(-100%)' },
  				to: { transform: 'translateX(0)' }
  			},
  			'slide-up': {
  				from: { transform: 'translateY(10px)', opacity: '0' },
  				to: { transform: 'translateY(0)', opacity: '1' }
  			},
  			'fade-in': {
  				from: { opacity: '0' },
  				to: { opacity: '1' }
  			}
  		},
  		animation: {
  			'accordion-down': 'accordion-down 0.2s ease-out',
  			'accordion-up': 'accordion-up 0.2s ease-out',
  			'slide-in': 'slide-in 0.3s ease-out',
  			'slide-up': 'slide-up 0.3s ease-out',
  			'fade-in': 'fade-in 0.3s ease-in-out',
  			'sync': 'spin 1.5s linear infinite'
  		}
  	}
  },
  safelist: [
    // Activity type colors — must not be purged
    "bg-green-500", "text-green-700", "border-green-500", "bg-green-50", "text-green-600", "text-green-700", "text-green-600",
    "bg-purple-400", "text-purple-700", "border-purple-500", "bg-purple-50", "text-purple-600",
    "bg-blue-400", "text-blue-600", "border-blue-500", "bg-blue-50",
    "bg-amber-400", "text-amber-600", "text-amber-700", "border-amber-500", "bg-amber-50",
  ],
  plugins: [require("tailwindcss-animate")],
}