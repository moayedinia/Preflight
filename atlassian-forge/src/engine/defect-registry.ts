/**
 * Preflight Canonical Defect Registry (TypeScript Port)
 * Strictly matches defects/registry.json (Spec v4.0.0) for Codegeist 2026.
 */

export type Tier = 'red' | 'orange' | 'yellow';
export type Severity = 'P0' | 'P1' | 'P2' | 'P3';
export type Area = 'security' | 'reliability' | 'correctness' | 'maintainability';

export interface DefectDefinition {
  id: string;
  rule: string;
  canonical_name: string;
  tier: Tier;
  area: Area;
  penalty: number;
  severity: Severity;
  plain_english: string;
  repair_template: string;
}

export interface DefectFinding {
  id: string;
  rule: string;
  tier: Tier;
  severity: Severity;
  area: Area;
  file?: string;
  line?: number;
  snippet?: string;
  explanation: string;
  unconfirmed: boolean;
  repair_prompt?: string;
}

export const CANONICAL_DEFECTS: DefectDefinition[] = [
  {
    id: "RED-01",
    rule: "Leaked API keys",
    canonical_name: "Leaked API keys",
    tier: "red",
    area: "security",
    penalty: 40,
    severity: "P0",
    plain_english: "Your secret key is visible to anyone who opens your site. They can spend your money or compromise accounts.",
    repair_template: "Move the secret key out of frontend code into server environment variables (.env). Access it only via backend API routes."
  },
  {
    id: "RED-02",
    rule: "Unprotected admin routes",
    canonical_name: "Unprotected admin routes",
    tier: "red",
    area: "security",
    penalty: 40,
    severity: "P0",
    plain_english: "Your admin page is hidden, not protected. Anyone who guesses the address can delete your data.",
    repair_template: "Add an authentication and authorization middleware guard before rendering the admin route or processing its requests."
  },
  {
    id: "RED-03",
    rule: "Database injection",
    canonical_name: "Database injection",
    tier: "red",
    area: "security",
    penalty: 40,
    severity: "P0",
    plain_english: "Someone typing the right characters into your search box could read or destroy your database.",
    repair_template: "Replace string interpolation or raw query concatenation with parameterized queries or an ORM prepared statement."
  },
  {
    id: "RED-04",
    rule: "Crashes on unexpected input",
    canonical_name: "Crashes on unexpected input",
    tier: "red",
    area: "reliability",
    penalty: 40,
    severity: "P0",
    plain_english: "If a user leaves a field empty or passes malformed data, your whole application returns an unhandled error.",
    repair_template: "Add schema validation (e.g. Zod, Pydantic) and null/undefined boundary checks to handle edge cases gracefully."
  },
  {
    id: "RED-05",
    rule: "Infinite loops",
    canonical_name: "Infinite loops",
    tier: "red",
    area: "reliability",
    penalty: 40,
    severity: "P0",
    plain_english: "This component freezes the browser and never stops re-rendering or looping.",
    repair_template: "Fix the effect dependency array or loop termination condition to ensure state updates do not trigger endless cycles."
  },
  {
    id: "RED-06",
    rule: "Dead buttons on the main flow",
    canonical_name: "Dead buttons on the main flow",
    tier: "red",
    area: "reliability",
    penalty: 40,
    severity: "P0",
    plain_english: "Your Pay or Submit button does nothing. Customers cannot complete their primary action.",
    repair_template: "Attach an active, validated onClick handler and form submission listener to the button."
  },
  {
    id: "ORANGE-07",
    rule: "No loading state, double submission",
    canonical_name: "No loading state, double submission",
    tier: "orange",
    area: "reliability",
    penalty: 25,
    severity: "P1",
    plain_english: "Impatient users who click twice get charged twice because the button does not disable while submitting.",
    repair_template: "Disable the submit button and display a loading indicator immediately upon initial user click."
  },
  {
    id: "ORANGE-08",
    rule: "No limits on what people can type",
    canonical_name: "No limits on what people can type",
    tier: "orange",
    area: "correctness",
    penalty: 25,
    severity: "P1",
    plain_english: "A user typing 100,000 characters breaks your page layout or causes database buffer overflow.",
    repair_template: "Enforce maxLength constraints and payload size boundaries on both frontend inputs and backend endpoints."
  },
  {
    id: "ORANGE-09",
    rule: "No search debounce",
    canonical_name: "No search debounce",
    tier: "orange",
    area: "reliability",
    penalty: 25,
    severity: "P1",
    plain_english: "Every keystroke fires an API request, overloading your server or exhausting third-party rate limits.",
    repair_template: "Wrap the search input change handler in a debounce hook (e.g. 300ms) before initiating network requests."
  },
  {
    id: "ORANGE-10",
    rule: "Missing error boundaries",
    canonical_name: "Missing error boundaries",
    tier: "orange",
    area: "reliability",
    penalty: 25,
    severity: "P1",
    plain_english: "A single failed widget crashes the entire screen into a blank white page.",
    repair_template: "Wrap the view in an ErrorBoundary component with a user-friendly recovery UI fallback."
  },
  {
    id: "YELLOW-11",
    rule: "Console logs in production",
    canonical_name: "Console logs in production",
    tier: "yellow",
    area: "maintainability",
    penalty: 4,
    severity: "P2",
    plain_english: "Debug console.log statements clutter developer tools and may inadvertently leak internal state.",
    repair_template: "Strip or guard console.log statements using build-time minification or production environment checks."
  },
  {
    id: "YELLOW-12",
    rule: "Missing API documentation",
    canonical_name: "Missing API documentation",
    tier: "yellow",
    area: "maintainability",
    penalty: 4,
    severity: "P3",
    plain_english: "Public API endpoints lack OpenAPI or JSDoc documentation, slowing down team adoption.",
    repair_template: "Add OpenAPI docstrings and parameter descriptions to all exported endpoints and functions."
  },
  {
    id: "YELLOW-13",
    rule: "Basic accessibility violations",
    canonical_name: "Basic accessibility violations",
    tier: "yellow",
    area: "maintainability",
    penalty: 4,
    severity: "P3",
    plain_english: "Interactive elements lack accessible names (aria-label, alt text), hindering screen reader users.",
    repair_template: "Add descriptive aria-label, alt text, or semantic HTML roles to interactive buttons and image tags."
  }
];

export function getDefectById(id: string): DefectDefinition | undefined {
  return CANONICAL_DEFECTS.find(d => d.id.toUpperCase() === id.toUpperCase());
}

export function getAllDefects(): DefectDefinition[] {
  return [...CANONICAL_DEFECTS];
}

/**
 * Lightweight deterministic pattern scanner for code diffs / text.
 * Runs directly on Forge without requiring external AI or execution sandbox.
 */
export function scanDiffForDefects(diffText: string, filePath?: string): DefectFinding[] {
  const findings: DefectFinding[] = [];
  const lines = diffText.split('\n');

  // RED-01: Leaked API Keys / Secrets
  const secretRegex = /(?:sk-[a-zA-Z0-9_-]{20,}|ghp_[a-zA-Z0-9]{30,}|AKIA[0-9A-Z]{16}|vultr_[a-zA-Z0-9]{24,}|api[_-]?key\s*[:=]\s*["'][a-zA-Z0-9_\-]{20,}["'])/i;
  // RED-02: Unprotected Admin routes
  const adminRegex = /(?:app\.(?:get|post|put)\s*\(\s*["']\/(?:api\/)?admin|\/(?:admin|dashboard\/admin)["'])/i;
  // RED-03: SQL Injection (catches string concat and template string interpolation, ignores $1 parameterized queries)
  const sqlInjRegex = /(?:SELECT\s+.+\s+FROM\s+.+\s+WHERE\s+.+(?:\s*\+\s*|\$\{)|execute\s*\(\s*f["'].*SELECT.*\{)/i;
  // RED-06: Dead button
  const deadBtnRegex = /<(?:button|Button)[^>]*onClick\s*=\s*\{\s*\(\s*\)\s*=>\s*\{\s*\}\s*\}/i;
  // ORANGE-07: Double submission
  const doubleSubmitRegex = /(?:onClick\s*=\s*\{(?:\s*async\s*)?\(\s*\)\s*=>\s*fetch\([^)]+\)\s*\})/i;
  // ORANGE-09: Un-debounced search
  const unDebouncedRegex = /(?:onChange\s*=\s*\{\s*(?:\(?e\)?\s*=>\s*fetch|handleSearch)\s*\})/i;
  // YELLOW-11: Console logs in production (ignores guarded development logs)
  const consoleLogRegex = /^\+?.*console\.log\s*\(/;

  lines.forEach((line, idx) => {
    // Only inspect added lines in diffs
    if (diffText.includes('diff --git') && !line.startsWith('+')) return;
    const cleanLine = line.replace(/^\+/, '');

    if (secretRegex.test(cleanLine)) {
      const def = getDefectById("RED-01")!;
      findings.push({
        id: def.id,
        rule: def.rule,
        tier: def.tier,
        severity: def.severity,
        area: def.area,
        file: filePath || "diff",
        line: idx + 1,
        snippet: cleanLine.trim().slice(0, 140),
        explanation: def.plain_english,
        unconfirmed: false,
        repair_prompt: `Fix ${def.rule}: ${def.repair_template}`
      });
    }

    if (sqlInjRegex.test(cleanLine)) {
      const def = getDefectById("RED-03")!;
      findings.push({
        id: def.id,
        rule: def.rule,
        tier: def.tier,
        severity: def.severity,
        area: def.area,
        file: filePath || "diff",
        line: idx + 1,
        snippet: cleanLine.trim().slice(0, 140),
        explanation: def.plain_english,
        unconfirmed: false,
        repair_prompt: `Fix ${def.rule}: ${def.repair_template}`
      });
    }

    if (deadBtnRegex.test(cleanLine)) {
      const def = getDefectById("RED-06")!;
      findings.push({
        id: def.id,
        rule: def.rule,
        tier: def.tier,
        severity: def.severity,
        area: def.area,
        file: filePath || "diff",
        line: idx + 1,
        snippet: cleanLine.trim().slice(0, 140),
        explanation: def.plain_english,
        unconfirmed: false,
        repair_prompt: `Fix ${def.rule}: ${def.repair_template}`
      });
    }

    if (doubleSubmitRegex.test(cleanLine)) {
      const def = getDefectById("ORANGE-07")!;
      findings.push({
        id: def.id,
        rule: def.rule,
        tier: def.tier,
        severity: def.severity,
        area: def.area,
        file: filePath || "diff",
        line: idx + 1,
        snippet: cleanLine.trim().slice(0, 140),
        explanation: def.plain_english,
        unconfirmed: false,
        repair_prompt: `Fix ${def.rule}: ${def.repair_template}`
      });
    }

    if (unDebouncedRegex.test(cleanLine)) {
      const def = getDefectById("ORANGE-09")!;
      findings.push({
        id: def.id,
        rule: def.rule,
        tier: def.tier,
        severity: def.severity,
        area: def.area,
        file: filePath || "diff",
        line: idx + 1,
        snippet: cleanLine.trim().slice(0, 140),
        explanation: def.plain_english,
        unconfirmed: false,
        repair_prompt: `Fix ${def.rule}: ${def.repair_template}`
      });
    }

    if (consoleLogRegex.test(line) && !line.includes('NODE_ENV === "development"') && !line.includes('__DEV__')) {
      const def = getDefectById("YELLOW-11")!;
      findings.push({
        id: def.id,
        rule: def.rule,
        tier: def.tier,
        severity: def.severity,
        area: def.area,
        file: filePath || "diff",
        line: idx + 1,
        snippet: cleanLine.trim().slice(0, 140),
        explanation: def.plain_english,
        unconfirmed: false,
        repair_prompt: `Fix ${def.rule}: ${def.repair_template}`
      });
    }
  });

  return findings;
}
