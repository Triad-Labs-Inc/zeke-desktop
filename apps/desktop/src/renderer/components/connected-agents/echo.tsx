/** Echo waving hello, for a page with nothing on it yet. */
export function Echo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 400 300" fill="none" aria-hidden="true" className={className}>
      <path
        d="M166 52L57 262H343L234 52Z"
        fill="#FFFFFF"
        fillOpacity=".035"
        className="hidden dark:block"
      />
      <ellipse cx="200" cy="256" rx="144" ry="15" className="fill-[#ECEEF3] dark:fill-[#303136]" />
      <path
        d="M121 175C100 95 133 48 166 110L185 147L219 145Q258 70 291 123Q303 144 278 178C313 235 261 253 202 250C120 255 87 218 121 175Z"
        fill="#DAD9F5"
      />
      <path d="M232 149Q261 108 274 151" stroke="#9998BC" strokeWidth="7" strokeLinecap="round" />
      <ellipse cx="164" cy="184" rx="8" ry="15" fill="#151619" />
      <ellipse cx="227" cy="184" rx="8" ry="15" fill="#151619" />
      <path d="M189 202q7 9 14 0" stroke="#151619" strokeWidth="4" strokeLinecap="round" />
      <ellipse cx="158" cy="248" rx="25" ry="12" fill="#DAD9F5" />
      <ellipse cx="239" cy="248" rx="25" ry="12" fill="#DAD9F5" />
      <ellipse
        cx="200"
        cy="49"
        rx="49"
        ry="14"
        transform="rotate(-9 200 49)"
        stroke="#C2603F"
        strokeWidth="11"
      />
      <path
        d="M266 35l18 -12 M271 48l21 1"
        strokeWidth="4"
        strokeLinecap="round"
        className="stroke-foreground"
      />
    </svg>
  );
}
