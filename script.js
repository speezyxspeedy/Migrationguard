/**
 * MigrationGuard — Database Migration Risk Analyzer
 * Pure vanilla JavaScript (ES module). Runs 100% locally in the browser.
 */

/* ============================================================================
   1. Constants, Defaults & LocalStorage Persistence
   ============================================================================ */

const STORAGE_KEYS = {
  PREFS: 'migrationguard_prefs_v1',
  HISTORY: 'migrationguard_history_v1',
  ACTIVITY: 'migrationguard_activity_v1',
};

const DEFAULT_PREFS = {
  theme: 'dark',
  dialect: 'postgresql',
  strictMode: false,
  autoSave: true,
  projects: ['core-platform-db', 'billing-ledger', 'analytics-warehouse'],
  activeProject: 'core-platform-db',
};

const DIALECT_LABELS = {
  postgresql: 'PostgreSQL',
  mysql: 'MySQL',
  standard: 'Standard SQL',
};

const SEVERITY_ORDER = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

const SEVERITY_LABELS = {
  critical: 'Critical',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
};

const ROLLBACK_STATUS = {
  AVAILABLE: 'Rollback available',
  INCOMPLETE: 'Rollback incomplete',
  MANUAL: 'Manual recovery required',
};

const Storage = {
  loadPrefs() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.PREFS);
      if (!raw) return { ...DEFAULT_PREFS, projects: [...DEFAULT_PREFS.projects] };
      const parsed = JSON.parse(raw);
      const projects = Array.isArray(parsed.projects) && parsed.projects.length > 0
        ? parsed.projects
        : [...DEFAULT_PREFS.projects];
      const activeProject = projects.includes(parsed.activeProject)
        ? parsed.activeProject
        : projects[0];
      return {
        theme: parsed.theme === 'light' ? 'light' : 'dark',
        dialect: DIALECT_LABELS[parsed.dialect] ? parsed.dialect : 'postgresql',
        strictMode: Boolean(parsed.strictMode),
        autoSave: parsed.autoSave !== undefined ? Boolean(parsed.autoSave) : true,
        projects,
        activeProject,
      };
    } catch {
      return { ...DEFAULT_PREFS, projects: [...DEFAULT_PREFS.projects] };
    }
  },

  savePrefs(prefs) {
    try {
      localStorage.setItem(STORAGE_KEYS.PREFS, JSON.stringify(prefs));
    } catch {
      // Ignore quota errors cleanly
    }
  },

  loadHistory() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.HISTORY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  },

  saveHistory(history) {
    try {
      localStorage.setItem(STORAGE_KEYS.HISTORY, JSON.stringify(history));
    } catch {
      // Ignore quota errors cleanly
    }
  },

  loadActivity() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.ACTIVITY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  },

  saveActivity(activity) {
    try {
      localStorage.setItem(STORAGE_KEYS.ACTIVITY, JSON.stringify(activity.slice(0, 40)));
    } catch {
      // Ignore quota errors cleanly
    }
  },
};

/* ============================================================================
   2. Realistic Sample Migrations
   ============================================================================ */

const SAMPLES = {
  'drop-table': {
    name: '20261202_retire_legacy_sessions.sql',
    dialect: 'postgresql',
    prevSql: `-- Baseline production schema (v14.2)
CREATE TABLE users (
  id BIGINT PRIMARY KEY,
  email VARCHAR(255) NOT NULL,
  legacy_token VARCHAR(128),
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE user_sessions (
  session_id UUID PRIMARY KEY,
  user_id BIGINT NOT NULL,
  ip_address VARCHAR(45),
  expires_at TIMESTAMP NOT NULL
);

CREATE TABLE audit_logs (
  id BIGINT PRIMARY KEY,
  actor_id BIGINT NOT NULL,
  action VARCHAR(64) NOT NULL,
  created_at TIMESTAMP NOT NULL
);`,
    newSql: `-- Migration: Retire legacy session storage
-- Reminder: Do NOT run DROP TABLE users; that table stays active.
/* Multi-line comment check: TRUNCATE TABLE users; is intentionally ignored */

COMMENT ON TABLE users IS 'Retained after retiring legacy DROP TABLE notice in v15';

DROP TABLE user_sessions CASCADE;

TRUNCATE TABLE audit_logs;

ALTER TABLE users DROP COLUMN legacy_token;`,
  },

  'not-null': {
    name: '20261202_enforce_customer_billing_fields.sql',
    dialect: 'postgresql',
    prevSql: `-- Existing customers table (~4.2M rows in production)
CREATE TABLE customers (
  id BIGINT PRIMARY KEY,
  company_name VARCHAR(200) NOT NULL,
  tax_id VARCHAR(64),
  region VARCHAR(32) NOT NULL DEFAULT 'us-east',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);`,
    newSql: `-- Migration: Enforce billing identifiers and lookup indexing
ALTER TABLE customers
  ADD COLUMN billing_email VARCHAR(255) NOT NULL;

ALTER TABLE customers
  ALTER COLUMN tax_id SET NOT NULL;

ALTER TABLE customers
  ADD CONSTRAINT uq_customers_tax_id UNIQUE (tax_id);

CREATE INDEX idx_customers_region_created
  ON customers (region, created_at);

ALTER TABLE customers
  ADD COLUMN referral_code VARCHAR(32);`,
  },

  'modify-pk': {
    name: '20261202_rebuild_orders_primary_key.sql',
    dialect: 'postgresql',
    prevSql: `-- Production orders table (~180M rows)
CREATE TABLE orders (
  id BIGINT PRIMARY KEY,
  account_id BIGINT NOT NULL,
  external_ref VARCHAR(128),
  total_cents BIGINT NOT NULL,
  status VARCHAR(32) DEFAULT 'pending',
  created_at TIMESTAMP NOT NULL
);

CREATE INDEX idx_orders_account_id ON orders (account_id);`,
    newSql: `-- Migration: Convert orders to composite primary key and compact ID
ALTER TABLE orders
  DROP CONSTRAINT orders_pkey;

ALTER TABLE orders
  ALTER COLUMN id TYPE INTEGER;

ALTER TABLE orders
  ADD CONSTRAINT orders_pkey PRIMARY KEY (account_id, id);

ALTER TABLE orders
  RENAME COLUMN external_ref TO order_reference;

ALTER TABLE orders
  ADD CONSTRAINT fk_orders_account
  FOREIGN KEY (account_id) REFERENCES accounts (id);

DROP INDEX idx_orders_account_id;`,
  },

  'safe-additive': {
    name: '20261202_add_customer_preferences.sql',
    dialect: 'postgresql',
    prevSql: `-- Baseline customers schema
CREATE TABLE customers (
  id BIGINT PRIMARY KEY,
  email VARCHAR(255) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);`,
    newSql: `-- Safe additive rollout for localization preferences
ALTER TABLE customers
  ADD COLUMN preferred_locale VARCHAR(16) NULL;

CREATE INDEX CONCURRENTLY idx_customers_locale
  ON customers (preferred_locale);

COMMENT ON COLUMN customers.preferred_locale
  IS 'Optional ISO locale code used for transactional emails';`,
  },
};

/* ============================================================================
   3. SQL Lexical Parser, Comment/String Stripper & Syntax Highlighter
   ============================================================================ */

const SQL_DANGER_WORDS = new Set([
  'DROP',
  'TRUNCATE',
  'DELETE',
  'CASCADE',
  'FORCE',
  'VACUUM',
  'CLUSTER',
]);

const SQL_KEYWORDS = new Set([
  'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET',
  'CREATE', 'ALTER', 'TABLE', 'COLUMN', 'INDEX', 'UNIQUE', 'PRIMARY', 'KEY',
  'FOREIGN', 'REFERENCES', 'CONSTRAINT', 'ADD', 'MODIFY', 'CHANGE', 'RENAME',
  'TO', 'TYPE', 'USING', 'DEFAULT', 'NOT', 'NULL', 'CHECK', 'CONCURRENTLY',
  'IF', 'EXISTS', 'BEGIN', 'COMMIT', 'ROLLBACK', 'TRANSACTION', 'COMMENT',
  'ON', 'IS', 'AS', 'AND', 'OR', 'IN', 'VALID', 'VALIDATE', 'SCHEMA',
  'DATABASE', 'VIEW', 'TRIGGER', 'ENABLE', 'DISABLE', 'TABLESPACE',
  'ALGORITHM', 'LOCK', 'INPLACE', 'COPY', 'NONE', 'AFTER', 'BEFORE',
  'GENERATED', 'ALWAYS', 'STORED', 'IDENTITY', 'RESTART', 'FULL', 'ONLY',
]);

const SQL_TYPES = new Set([
  'INT', 'INT2', 'INT4', 'INT8', 'INTEGER', 'BIGINT', 'SMALLINT', 'TINYINT',
  'MEDIUMINT', 'SERIAL', 'BIGSERIAL', 'SMALLSERIAL', 'VARCHAR', 'CHAR',
  'CHARACTER', 'VARYING', 'TEXT', 'CLOB', 'BLOB', 'BYTEA', 'BOOLEAN', 'BOOL',
  'NUMERIC', 'DECIMAL', 'FLOAT', 'DOUBLE', 'REAL', 'PRECISION', 'DATE',
  'TIME', 'TIMESTAMP', 'TIMESTAMPTZ', 'DATETIME', 'UUID', 'JSON', 'JSONB',
  'ENUM', 'INET', 'CIDR', 'ARRAY',
]);

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const SqlParser = {
  /**
   * Produces a comment-free, string-sanitized copy of SQL preserving line count.
   * Keywords inside -- comments, /* comments *\/, # comments, 'strings', and $$strings$$
   * are replaced so static risk rules never produce false positives from comments or text.
   */
  stripCommentsAndStrings(sql) {
    let out = '';
    const len = sql.length;
    let i = 0;

    while (i < len) {
      const ch = sql[i];
      const next = sql[i + 1];

      // Single-line comment: --
      if (ch === '-' && next === '-') {
        while (i < len && sql[i] !== '\n') {
          out += ' ';
          i += 1;
        }
        continue;
      }

      // MySQL # line comment
      if (ch === '#') {
        while (i < len && sql[i] !== '\n') {
          out += ' ';
          i += 1;
        }
        continue;
      }

      // Block comment: /* ... */
      if (ch === '/' && next === '*') {
        out += '  ';
        i += 2;
        while (i < len) {
          if (sql[i] === '*' && sql[i + 1] === '/') {
            out += '  ';
            i += 2;
            break;
          }
          out += sql[i] === '\n' ? '\n' : ' ';
          i += 1;
        }
        continue;
      }

      // PostgreSQL dollar-quoted string: $$...$$ or $tag$...$tag$
      if (ch === '$') {
        const match = sql.slice(i).match(/^\$([A-Za-z0-9_]*)\$/);
        if (match) {
          const tag = match[0];
          const closeIdx = sql.indexOf(tag, i + tag.length);
          if (closeIdx !== -1) {
            const slice = sql.slice(i, closeIdx + tag.length);
            out += "''" + slice.replace(/[^\n]/g, ' ').slice(2);
            i = closeIdx + tag.length;
            continue;
          }
        }
      }

      // Single-quoted string literal: '...'
      if (ch === "'") {
        out += "''";
        i += 1;
        while (i < len) {
          if (sql[i] === '\\' && i + 1 < len) {
            i += 2;
            continue;
          }
          if (sql[i] === "'") {
            if (sql[i + 1] === "'") {
              i += 2;
              continue;
            }
            i += 1;
            break;
          }
          if (sql[i] === '\n') out += '\n';
          i += 1;
        }
        continue;
      }

      out += ch;
      i += 1;
    }

    return out;
  },

  /**
   * Splits SQL into individual statements while respecting comments and string literals.
   * Returns an array of { index, raw, clean, startLine, endLine }.
   */
  splitStatements(sql) {
    if (!sql || !sql.trim()) return [];
    const statements = [];
    const len = sql.length;

    let stmtStart = 0;
    let line = 1;
    let stmtStartLine = 1;
    let i = 0;

    const pushSegment = (rawSegment, sLine, eLine) => {
      const trimmedRaw = rawSegment.trim();
      if (!trimmedRaw) return;
      const clean = SqlParser.stripCommentsAndStrings(trimmedRaw).replace(/\s+/g, ' ').trim();
      // Ignore comment-only blocks that have no executable SQL
      if (!clean || clean === ';') return;
      statements.push({
        index: statements.length + 1,
        raw: trimmedRaw,
        clean: clean.replace(/;\s*$/, '').trim(),
        startLine: sLine,
        endLine: eLine,
      });
    };

    while (i < len) {
      const ch = sql[i];
      const next = sql[i + 1];

      if (ch === '\n') {
        line += 1;
        i += 1;
        continue;
      }

      // Skip -- comments
      if (ch === '-' && next === '-') {
        while (i < len && sql[i] !== '\n') i += 1;
        continue;
      }

      // Skip # comments
      if (ch === '#') {
        while (i < len && sql[i] !== '\n') i += 1;
        continue;
      }

      // Skip /* */ block comments
      if (ch === '/' && next === '*') {
        i += 2;
        while (i < len) {
          if (sql[i] === '\n') line += 1;
          if (sql[i] === '*' && sql[i + 1] === '/') {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }

      // Skip dollar-quoted strings
      if (ch === '$') {
        const match = sql.slice(i).match(/^\$([A-Za-z0-9_]*)\$/);
        if (match) {
          const tag = match[0];
          const closeIdx = sql.indexOf(tag, i + tag.length);
          if (closeIdx !== -1) {
            const inner = sql.slice(i, closeIdx + tag.length);
            line += (inner.match(/\n/g) || []).length;
            i = closeIdx + tag.length;
            continue;
          }
        }
      }

      // Skip single-quoted strings
      if (ch === "'") {
        i += 1;
        while (i < len) {
          if (sql[i] === '\n') line += 1;
          if (sql[i] === '\\' && i + 1 < len) {
            i += 2;
            continue;
          }
          if (sql[i] === "'") {
            if (sql[i + 1] === "'") {
              i += 2;
              continue;
            }
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }

      // Skip double-quoted identifiers
      if (ch === '"') {
        i += 1;
        while (i < len) {
          if (sql[i] === '\n') line += 1;
          if (sql[i] === '"' && sql[i + 1] === '"') {
            i += 2;
            continue;
          }
          if (sql[i] === '"') {
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }

      // Statement delimiter
      if (ch === ';') {
        const segment = sql.slice(stmtStart, i + 1);
        const leadingNewlines = (segment.match(/^\s*/)[0].match(/\n/g) || []).length;
        pushSegment(segment, stmtStartLine + leadingNewlines, line);
        stmtStart = i + 1;
        stmtStartLine = line;
        i += 1;
        continue;
      }

      i += 1;
    }

    if (stmtStart < len) {
      const trailing = sql.slice(stmtStart);
      const leadingNewlines = (trailing.match(/^\s*/)[0].match(/\n/g) || []).length;
      pushSegment(trailing, stmtStartLine + leadingNewlines, line);
    }

    return statements;
  },

  /**
   * Syntax-highlights SQL safely for code overlays and report snippets.
   */
  highlightSql(sql) {
    if (!sql) return '';
    let result = '';
    const len = sql.length;
    let i = 0;

    while (i < len) {
      const ch = sql[i];
      const next = sql[i + 1];

      // -- line comment
      if (ch === '-' && next === '-') {
        let end = i + 2;
        while (end < len && sql[end] !== '\n') end += 1;
        result += `<span class="tok-cmt">${escapeHtml(sql.slice(i, end))}</span>`;
        i = end;
        continue;
      }

      // # line comment
      if (ch === '#') {
        let end = i + 1;
        while (end < len && sql[end] !== '\n') end += 1;
        result += `<span class="tok-cmt">${escapeHtml(sql.slice(i, end))}</span>`;
        i = end;
        continue;
      }

      // /* block comment */
      if (ch === '/' && next === '*') {
        let end = sql.indexOf('*/', i + 2);
        end = end === -1 ? len : end + 2;
        result += `<span class="tok-cmt">${escapeHtml(sql.slice(i, end))}</span>`;
        i = end;
        continue;
      }

      // Single-quoted string
      if (ch === "'") {
        let end = i + 1;
        while (end < len) {
          if (sql[end] === '\\' && end + 1 < len) {
            end += 2;
            continue;
          }
          if (sql[end] === "'") {
            if (sql[end + 1] === "'") {
              end += 2;
              continue;
            }
            end += 1;
            break;
          }
          end += 1;
        }
        result += `<span class="tok-str">${escapeHtml(sql.slice(i, end))}</span>`;
        i = end;
        continue;
      }

      // Numbers
      if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(sql[i - 1]))) {
        let end = i + 1;
        while (end < len && /[0-9.]/.test(sql[end])) end += 1;
        result += `<span class="tok-num">${escapeHtml(sql.slice(i, end))}</span>`;
        i = end;
        continue;
      }

      // Identifiers & Keywords
      if (/[A-Za-z_]/.test(ch)) {
        let end = i + 1;
        while (end < len && /[A-Za-z0-9_$]/.test(sql[end])) end += 1;
        const word = sql.slice(i, end);
        const upper = word.toUpperCase();
        if (SQL_DANGER_WORDS.has(upper)) {
          result += `<span class="tok-danger">${escapeHtml(word)}</span>`;
        } else if (SQL_KEYWORDS.has(upper)) {
          result += `<span class="tok-kw">${escapeHtml(word)}</span>`;
        } else if (SQL_TYPES.has(upper)) {
          result += `<span class="tok-type">${escapeHtml(word)}</span>`;
        } else {
          result += escapeHtml(word);
        }
        i = end;
        continue;
      }

      result += escapeHtml(ch);
      i += 1;
    }

    // Trailing newline ensures overlay scroll height matches textarea exactly
    return result.endsWith('\n') ? `${result} ` : result;
  },

  /**
   * Parses CREATE TABLE definitions into structured table metadata for schema-to-schema diffs.
   */
  parseCreateTables(statements) {
    const tables = new Map();

    for (const stmt of statements) {
      const m = stmt.clean.match(
        /^CREATE\s+(?:UNLOGGED\s+|TEMPORARY\s+|TEMP\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([`"\w.]+)\s*\(([\s\S]+)\)/i
      );
      if (!m) continue;

      const tableName = normalizeIdent(m[1]);
      const body = m[2];
      const parts = splitTopLevelCommas(body);
      const columns = new Map();
      let primaryKey = [];

      for (const rawPart of parts) {
        const part = rawPart.trim();
        if (!part) continue;

        // Table-level PRIMARY KEY
        const pkMatch = part.match(/^(?:CONSTRAINT\s+[`"\w]+\s+)?PRIMARY\s+KEY\s*\(([^)]+)\)/i);
        if (pkMatch) {
          primaryKey = pkMatch[1].split(',').map((c) => normalizeIdent(c));
          continue;
        }

        // Skip other table-level constraints
        if (/^(CONSTRAINT|FOREIGN\s+KEY|UNIQUE|CHECK|EXCLUDE|INDEX|KEY)\b/i.test(part)) {
          continue;
        }

        // Column definition: col_name TYPE [modifiers...]
        const colMatch = part.match(/^([`"\w]+)\s+([A-Za-z][A-Za-z0-9_]*(?:\s+VARYING|\s+PRECISION|\s+WITHOUT\s+TIME\s+ZONE|\s+WITH\s+TIME\s+ZONE)?(?:\s*\([^)]+\))?)(.*)$/i);
        if (!colMatch) continue;

        const colName = normalizeIdent(colMatch[1]);
        const rawType = colMatch[2].replace(/\s+/g, ' ').trim();
        const rest = colMatch[3] || '';
        const isPk = /\bPRIMARY\s+KEY\b/i.test(rest);
        const notNull = /\bNOT\s+NULL\b/i.test(rest) || isPk;
        const hasDefault = /\bDEFAULT\b/i.test(rest);

        if (isPk) {
          primaryKey.push(colName);
        }

        columns.set(colName, {
          name: colName,
          rawType,
          normalizedType: normalizeSqlType(rawType),
          notNull,
          hasDefault,
          primaryKey: isPk,
        });
      }

      tables.set(tableName, {
        name: tableName,
        columns,
        primaryKey,
        statement: stmt,
      });
    }

    return tables;
  },
};

function normalizeIdent(raw) {
  return raw.trim().replace(/^[`"]|[`"]$/g, '').toLowerCase();
}

function normalizeSqlType(rawType) {
  const upper = rawType.toUpperCase().replace(/\s+/g, ' ').trim();
  const baseMatch = upper.match(/^([A-Z0-9_ ]+?)(?:\((\d+)(?:,\s*(\d+))?\))?$/);
  if (!baseMatch) return { family: upper, raw: upper, length: null };

  let base = baseMatch[1].trim();
  const length = baseMatch[2] ? Number(baseMatch[2]) : null;
  const scale = baseMatch[3] ? Number(baseMatch[3]) : null;

  const aliases = {
    INT: 'INTEGER',
    INT4: 'INTEGER',
    INT2: 'SMALLINT',
    INT8: 'BIGINT',
    'CHARACTER VARYING': 'VARCHAR',
    CHAR: 'CHAR',
    BOOL: 'BOOLEAN',
    DEC: 'DECIMAL',
    NUMERIC: 'DECIMAL',
  };
  base = aliases[base] || base;

  return { family: base, raw: upper, length, scale };
}

function splitTopLevelCommas(str) {
  const result = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      result.push(str.slice(start, i));
      start = i + 1;
    }
  }
  if (start < str.length) result.push(str.slice(start));
  return result;
}

/**
 * Classifies whether a type transition from oldType -> newType is narrowing or incompatible.
 */
function classifyTypeChange(oldTypeStr, newTypeStr) {
  const oldT = normalizeSqlType(oldTypeStr);
  const newT = normalizeSqlType(newTypeStr);

  if (oldT.raw === newT.raw) return 'same';

  const intRank = { TINYINT: 1, SMALLINT: 2, MEDIUMINT: 3, INTEGER: 4, BIGINT: 5 };
  if (intRank[oldT.family] && intRank[newT.family]) {
    if (intRank[newT.family] < intRank[oldT.family]) return 'narrowing';
    return 'widening';
  }

  if (oldT.family === 'TEXT' && (newT.family === 'VARCHAR' || newT.family === 'CHAR')) {
    return 'narrowing';
  }
  if ((oldT.family === 'VARCHAR' || oldT.family === 'CHAR') && newT.family === 'TEXT') {
    return 'widening';
  }
  if (oldT.family === 'VARCHAR' && newT.family === 'VARCHAR') {
    if (oldT.length && newT.length && newT.length < oldT.length) return 'narrowing';
    if (oldT.length && newT.length && newT.length > oldT.length) return 'widening';
  }
  if (oldT.family === 'DECIMAL' && (newT.family === 'INTEGER' || newT.family === 'BIGINT' || newT.family === 'FLOAT')) {
    return 'narrowing';
  }
  if ((oldT.family === 'TIMESTAMP' || oldT.family === 'TIMESTAMPTZ' || oldT.family === 'DATETIME') && newT.family === 'DATE') {
    return 'narrowing';
  }

  return 'incompatible';
}

/* ============================================================================
   4. Rule-Based Risk Detection & Rollback Engine
   ============================================================================ */

const RiskEngine = {
  analyze({ prevSql, newSql, dialect, strictMode, migrationName, project }) {
    const prevStmts = SqlParser.splitStatements(prevSql || '');
    const newStmts = SqlParser.splitStatements(newSql || '');

    const prevTables = SqlParser.parseCreateTables(prevStmts);
    const newTables = SqlParser.parseCreateTables(newStmts);

    const findings = [];
    const seenKeys = new Set();

    const addFinding = (finding) => {
      const dedupeKey = `${finding.ruleId}|${finding.statement}|${finding.line || 0}`;
      if (seenKeys.has(dedupeKey)) return;
      seenKeys.add(dedupeKey);
      findings.push({
        id: `F-${String(findings.length + 1).padStart(2, '0')}`,
        ...finding,
      });
    };

    // Detect if the migration script contains an in-script archival/backup pattern
    const hasArchivePattern = newStmts.some((s) =>
      /\bCREATE\s+TABLE\s+[`"\w.]+\s+AS\s+SELECT\b/i.test(s.clean) ||
      /\bINSERT\s+INTO\s+[`"\w.]*(?:archive|backup|bak|old)[`"\w.]*\b/i.test(s.clean)
    );

    // Track backfilled columns (UPDATE table SET col = ... WHERE col IS NULL)
    const backfilledCols = new Set();
    for (const stmt of newStmts) {
      const upd = stmt.clean.match(/^UPDATE\s+([`"\w.]+)\s+SET\s+([`"\w]+)\s*=/i);
      if (upd && /\bWHERE\b/i.test(stmt.clean) && /\bIS\s+NULL\b/i.test(stmt.clean)) {
        backfilledCols.add(`${normalizeIdent(upd[1])}.${normalizeIdent(upd[2])}`);
      }
    }

    // Track whether the script uses transaction boundaries or CONCURRENTLY
    let hasTransactionControl = false;
    let hasConcurrentOp = false;
    let ddlCount = 0;

    // ------------------------------------------------------------------
    // A. Statement-level analysis on New Migration Script
    // ------------------------------------------------------------------
    for (const stmt of newStmts) {
      const clean = stmt.clean;
      const raw = stmt.raw;
      const line = stmt.startLine;

      if (/^(BEGIN|START\s+TRANSACTION|COMMIT)\b/i.test(clean)) {
        hasTransactionControl = true;
        continue;
      }

      if (/^(CREATE|ALTER|DROP|TRUNCATE)\b/i.test(clean)) {
        ddlCount += 1;
      }
      if (/\bCONCURRENTLY\b/i.test(clean)) {
        hasConcurrentOp = true;
      }

      // 1. CRITICAL: DROP DATABASE / DROP SCHEMA
      const dropDbMatch = clean.match(/^DROP\s+(DATABASE|SCHEMA)\s+(?:IF\s+EXISTS\s+)?([`"\w.]+)/i);
      if (dropDbMatch) {
        const objType = dropDbMatch[1].toUpperCase();
        const objName = dropDbMatch[2];
        addFinding({
          ruleId: 'DROP_DATABASE_OR_SCHEMA',
          ruleName: `Destructive ${objType} Removal`,
          severity: 'critical',
          line,
          statement: raw,
          manualReview: false,
          explanation: `Permanently deletes the entire ${objType.toLowerCase()} "${objName}" and all tables, views, and data contained inside it.`,
          impact: 'Total data loss and immediate service outage for every service relying on this namespace.',
          recommendedFix: 'Verify backups and move decommissioning to an isolated, peer-reviewed maintenance runbook rather than an automated application migration.',
          rollbackStatus: ROLLBACK_STATUS.MANUAL,
          rollbackNote: `Recreating ${objName} does not restore lost tables or data. Full backup or point-in-time recovery (PITR) is required.`,
          rollbackSql: `-- Manual recovery required: restore ${objType.toLowerCase()} ${objName} from verified snapshot/backup.`,
        });
        continue;
      }

      // 2. CRITICAL: DROP TABLE
      const dropTableMatch = clean.match(/^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([`"\w.,\s]+?)(?:\s+(CASCADE|RESTRICT))?$/i);
      if (dropTableMatch) {
        const tableName = dropTableMatch[1].trim();
        const isCascade = Boolean(dropTableMatch[2] && /CASCADE/i.test(dropTableMatch[2]));
        const recoveryNote = hasArchivePattern
          ? 'An archival copy statement appears in this script, but backup completeness must still be verified before execution.'
          : 'No archival copy or recovery strategy was detected in this migration script.';

        addFinding({
          ruleId: 'DROP_TABLE',
          ruleName: isCascade ? 'DROP TABLE with CASCADE' : 'Destructive DROP TABLE',
          severity: 'critical',
          line,
          statement: raw,
          manualReview: false,
          explanation: `Permanently drops table ${tableName}${isCascade ? ' along with all dependent views, foreign keys, and constraints via CASCADE' : ''}. ${recoveryNote}`,
          impact: 'Irreversible loss of all table rows and immediate errors in any running application queries referencing this table.',
          recommendedFix: 'Confirm zero reads/writes via query telemetry, take a verified snapshot or archive the table first, and stage removal across two releases (stop writing/reading -> rename -> drop).',
          rollbackStatus: ROLLBACK_STATUS.MANUAL,
          rollbackNote: 'Rollback requires restoring from a verified backup or recreating the table and re-importing archived data. Reverse SQL alone cannot recover dropped rows.',
          rollbackSql: `-- Manual recovery required: recreate ${tableName} from schema backup and restore rows from snapshot.`,
        });
        continue;
      }

      // 3. CRITICAL: TRUNCATE TABLE
      const truncateMatch = clean.match(/^TRUNCATE\s+(?:TABLE\s+)?(?:ONLY\s+)?([`"\w.,\s]+)/i);
      if (truncateMatch) {
        const tableName = truncateMatch[1].trim().split(/\s+(?:RESTART|CONTINUE|CASCADE|RESTRICT)\b/i)[0].trim();
        addFinding({
          ruleId: 'TRUNCATE_TABLE',
          ruleName: 'Destructive TRUNCATE TABLE',
          severity: 'critical',
          line,
          statement: raw,
          manualReview: false,
          explanation: `Removes every row in ${tableName} immediately and acquires an exclusive table lock. ${hasArchivePattern ? 'Verify archival copy before running.' : 'No recovery or archival step was detected in this script.'}`,
          impact: 'Irreversible loss of all existing table data and blocking of concurrent reads and writes during execution.',
          recommendedFix: 'Verify that this table is strictly ephemeral or take an export/snapshot beforehand. Prefer targeted, batched DELETE statements with a WHERE clause when retaining recent records.',
          rollbackStatus: ROLLBACK_STATUS.MANUAL,
          rollbackNote: 'TRUNCATE permanently removes rows and cannot be reversed by DDL. Recovery requires restoring from a backup or point-in-time recovery.',
          rollbackSql: `-- Manual recovery required: restore rows for ${tableName} from verified backup.`,
        });
        continue;
      }

      // 4. CRITICAL: Unbounded DELETE / UPDATE without WHERE
      const deleteMatch = clean.match(/^DELETE\s+FROM\s+([`"\w.]+)(.*)$/i);
      if (deleteMatch && !/\bWHERE\b/i.test(deleteMatch[2])) {
        const tableName = deleteMatch[1];
        addFinding({
          ruleId: 'UNBOUNDED_DELETE',
          ruleName: 'Unbounded DELETE Without WHERE Clause',
          severity: 'critical',
          line,
          statement: raw,
          manualReview: false,
          explanation: `Executes DELETE FROM ${tableName} without a WHERE predicate, deleting every row in the table.`,
          impact: 'Complete loss of table contents, heavy WAL/binlog amplification, and prolonged row/table lock contention.',
          recommendedFix: 'Add an explicit WHERE filter and run deletions in bounded batches during low-traffic windows, after backing up affected rows.',
          rollbackStatus: ROLLBACK_STATUS.MANUAL,
          rollbackNote: 'Once committed, deleted rows cannot be recovered via reverse SQL; restore from backup or PITR.',
          rollbackSql: `-- Manual recovery required: restore deleted rows in ${tableName} from snapshot.`,
        });
        continue;
      }

      const updateMatch = clean.match(/^UPDATE\s+([`"\w.]+)\s+SET\b(.*)$/i);
      if (updateMatch && !/\bWHERE\b/i.test(updateMatch[2])) {
        const tableName = updateMatch[1];
        addFinding({
          ruleId: 'UNBOUNDED_UPDATE',
          ruleName: 'Full-Table UPDATE Without WHERE Clause',
          severity: 'high',
          line,
          statement: raw,
          manualReview: true,
          explanation: `Updates every row in ${tableName} in a single transaction without a WHERE clause.`,
          impact: 'Overwrites prior values irreversibly across the entire table and may cause long lock waits, table bloat, and replication lag.',
          recommendedFix: 'Scope the UPDATE with a WHERE condition (e.g. WHERE column IS NULL) and execute in small primary-key batches.',
          rollbackStatus: ROLLBACK_STATUS.MANUAL,
          rollbackNote: 'Previous column values are overwritten and cannot be reconstructed without an audit log or backup.',
          rollbackSql: `-- Manual recovery required: restore prior values in ${tableName} from backup.`,
        });
        continue;
      }

      // 5. ALTER TABLE analysis (supports multi-clause ALTER TABLE statements)
      const alterMatch = clean.match(/^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?([`"\w.]+)\s+([\s\S]+)$/i);
      if (alterMatch) {
        const tableName = alterMatch[1];
        const tableNorm = normalizeIdent(tableName);
        const clauses = splitTopLevelCommas(alterMatch[2]);
        const prevTable = prevTables.get(tableNorm);

        if (clauses.length >= 3) {
          addFinding({
            ruleId: 'MULTI_OP_ALTER_TABLE',
            ruleName: 'Combined Multi-Operation ALTER TABLE',
            severity: 'medium',
            line,
            statement: raw,
            manualReview: true,
            explanation: `Combines ${clauses.length} schema alterations on ${tableName} in a single statement.`,
            impact: 'Increases lock hold duration and makes partial failure diagnosis and targeted rollback harder.',
            recommendedFix: 'Verify lock compatibility for each sub-clause and split blocking or high-risk steps into separate staged migrations.',
            rollbackStatus: ROLLBACK_STATUS.INCOMPLETE,
            rollbackNote: 'Each sub-clause requires its own inverse operation; destructive sub-clauses cannot be reversed.',
            rollbackSql: `-- Review individual rollback operations for ${tableName}.`,
          });
        }

        for (const rawClause of clauses) {
          const clause = rawClause.trim();
          if (!clause) continue;

          // 5a. CRITICAL: DROP COLUMN
          const dropColMatch = clause.match(/^DROP\s+(?:COLUMN\s+)?(?:IF\s+EXISTS\s+)?([`"\w]+)/i);
          if (dropColMatch && !/^DROP\s+(?:CONSTRAINT|INDEX|KEY|PRIMARY|FOREIGN|DEFAULT|TRIGGER)\b/i.test(clause)) {
            const colName = dropColMatch[1];
            addFinding({
              ruleId: 'DROP_COLUMN',
              ruleName: 'Dropping Column With Potential Data Loss',
              severity: 'critical',
              line,
              statement: raw,
              manualReview: false,
              explanation: `Drops column "${colName}" from ${tableName}. Any existing values stored in this column will be permanently discarded.`,
              impact: 'Irreversible data loss and immediate query failures in application builds still selecting or writing this column.',
              recommendedFix: 'Stop reading and writing the column in application code first, verify zero usage in production queries, archive values if required, then drop the column in a subsequent release.',
              rollbackStatus: ROLLBACK_STATUS.MANUAL,
              rollbackNote: `Recreating "${colName}" via ADD COLUMN creates an empty column and does not recover deleted data.`,
              rollbackSql: `-- Manual recovery required: ADD COLUMN cannot restore dropped data.\n-- Schema-only skeleton: ALTER TABLE ${tableName} ADD COLUMN ${colName} <original_type>;`,
            });
            continue;
          }

          // 5b. CRITICAL: DROP PRIMARY KEY or PK constraint
          const dropPkConstraint =
            /^DROP\s+PRIMARY\s+KEY\b/i.test(clause) ||
            /^DROP\s+CONSTRAINT\s+(?:IF\s+EXISTS\s+)?[`"\w]*(?:pkey|pk)[`"\w]*/i.test(clause);
          if (dropPkConstraint) {
            addFinding({
              ruleId: 'DROP_PRIMARY_KEY',
              ruleName: 'Dropping or Rebuilding Primary Key',
              severity: 'critical',
              line,
              statement: raw,
              manualReview: false,
              explanation: `Drops the primary key constraint on ${tableName}. Modifying a primary key on a populated production table is one of the highest-risk schema changes.`,
              impact: 'Acquires an ACCESS EXCLUSIVE / table-level lock, breaks logical replication without replica identity, and may invalidate referencing foreign keys.',
              recommendedFix: 'Avoid in-place primary key rewrites on large tables. Use a shadow-table migration strategy (create new table, dual-write/backfill, verify, atomic swap) during a planned maintenance window.',
              rollbackStatus: ROLLBACK_STATUS.MANUAL,
              rollbackNote: 'Re-adding the previous primary key requires an exclusive lock and will fail if duplicate or null keys were introduced after removal.',
              rollbackSql: `-- Manual recovery required: verify uniqueness and restore previous PRIMARY KEY on ${tableName}.`,
            });
            continue;
          }

          // 5c. HIGH: ADD PRIMARY KEY on existing table
          if (/^ADD\s+(?:CONSTRAINT\s+[`"\w]+\s+)?PRIMARY\s+KEY\b/i.test(clause)) {
            addFinding({
              ruleId: 'ADD_PRIMARY_KEY',
              ruleName: 'Adding Primary Key to Existing Table',
              severity: 'high',
              line,
              statement: raw,
              manualReview: true,
              explanation: `Adds a PRIMARY KEY constraint on ${tableName}, which implicitly builds a unique index and enforces NOT NULL on all key columns.`,
              impact: 'Locks the table against writes while scanning all existing rows; fails if any duplicate or NULL values exist.',
              recommendedFix: dialect === 'postgresql'
                ? 'First create a UNIQUE INDEX CONCURRENTLY on the target columns and enforce NOT NULL via a validated check, then attach it with ADD PRIMARY KEY USING INDEX.'
                : 'Validate uniqueness and non-nullability beforehand and consider an online schema migration tool (gh-ost / pt-online-schema-change) for large tables.',
              rollbackStatus: ROLLBACK_STATUS.INCOMPLETE,
              rollbackNote: 'Dropping the newly added primary key requires an exclusive lock and may affect newly created dependent foreign keys.',
              rollbackSql: `ALTER TABLE ${tableName} DROP CONSTRAINT <pk_constraint_name>;`,
            });
            continue;
          }

          // 5d. HIGH: SET NOT NULL (PostgreSQL / Standard)
          const setNotNullMatch = clause.match(/^ALTER\s+(?:COLUMN\s+)?([`"\w]+)\s+SET\s+NOT\s+NULL\b/i);
          if (setNotNullMatch) {
            const colName = setNotNullMatch[1];
            const isBackfilled = backfilledCols.has(`${tableNorm}.${normalizeIdent(colName)}`);
            addFinding({
              ruleId: 'SET_NOT_NULL',
              ruleName: isBackfilled
                ? 'SET NOT NULL (With Backfill Detected — Verify Lock)'
                : 'Changing Column to NOT NULL Without Backfill',
              severity: isBackfilled ? 'medium' : 'high',
              line,
              statement: raw,
              manualReview: true,
              explanation: isBackfilled
                ? `Sets "${colName}" on ${tableName} to NOT NULL after an UPDATE backfill in this script. Verify that no concurrent writes can insert NULLs and check table-scan lock duration.`
                : `Changes "${colName}" on ${tableName} from nullable to NOT NULL without a detected default or backfill step.`,
              impact: 'Migration immediately aborts if any existing row contains NULL; acquires an ACCESS EXCLUSIVE lock while scanning the entire table unless backed by a validated CHECK constraint.',
              recommendedFix: dialect === 'postgresql'
                ? `Use a staged rollout: (1) backfill NULL values in batches, (2) ALTER TABLE ${tableName} ADD CONSTRAINT chk_${normalizeIdent(colName)}_nn CHECK (${colName} IS NOT NULL) NOT VALID, (3) VALIDATE CONSTRAINT, then (4) SET NOT NULL.`
                : `Backfill all NULL values in batches and set a column DEFAULT before enforcing NOT NULL.`,
              rollbackStatus: ROLLBACK_STATUS.AVAILABLE,
              rollbackNote: 'Constraint can be reversed with DROP NOT NULL; existing data remains intact.',
              rollbackSql: `ALTER TABLE ${tableName} ALTER COLUMN ${colName} DROP NOT NULL;`,
            });
            continue;
          }

          // 5e. HIGH: Unsafe Data Type Change (ALTER COLUMN ... TYPE)
          const alterTypeMatch = clause.match(/^ALTER\s+(?:COLUMN\s+)?([`"\w]+)\s+(?:SET\s+DATA\s+)?TYPE\s+([A-Za-z0-9_]+(?:\s+VARYING|\s+PRECISION)?(?:\s*\([^)]+\))?)/i);
          if (alterTypeMatch) {
            const colName = alterTypeMatch[1];
            const newType = alterTypeMatch[2].trim();
            const prevCol = prevTable ? prevTable.columns.get(normalizeIdent(colName)) : null;
            const changeClass = prevCol ? classifyTypeChange(prevCol.rawType, newType) : 'unknown';

            const isNarrowOrIncompat = changeClass === 'narrowing' || changeClass === 'incompatible' || changeClass === 'unknown';
            const severity = isNarrowOrIncompat ? 'high' : 'medium';
            const typeContext = prevCol
              ? `Changes "${colName}" on ${tableName} from ${prevCol.rawType} to ${newType} (${changeClass} transition).`
              : `Alters data type of "${colName}" on ${tableName} to ${newType}. Previous column type was not provided for exact comparison.`;

            addFinding({
              ruleId: 'ALTER_COLUMN_TYPE',
              ruleName: changeClass === 'narrowing'
                ? 'Narrowing Column Data Type Change'
                : 'Potentially Unsafe Column Data Type Change',
              severity,
              line,
              statement: raw,
              manualReview: true,
              explanation: typeContext,
              impact: 'May rewrite the entire table under an exclusive lock, fail on out-of-range values, or silently truncate/coerce data precision.',
              recommendedFix: 'Verify all existing values fit the target type. For large tables or incompatible conversions, use expand-and-contract: add a new typed column, dual-write & backfill, switch reads, then deprecate the old column.',
              rollbackStatus: changeClass === 'narrowing' ? ROLLBACK_STATUS.MANUAL : ROLLBACK_STATUS.INCOMPLETE,
              rollbackNote: changeClass === 'narrowing'
                ? 'Reverting the column type cannot restore precision or values truncated during conversion. Manual verification or backup recovery may be required.'
                : 'Reverting the column type may trigger a second full table rewrite under an exclusive lock.',
              rollbackSql: prevCol
                ? `ALTER TABLE ${tableName} ALTER COLUMN ${colName} TYPE ${prevCol.rawType}; -- Verify no data truncation occurred`
                : `-- Review original data type before reverting ${tableName}.${colName}.`,
            });
            continue;
          }

          // 5f. MySQL MODIFY / CHANGE COLUMN (covers type change, NOT NULL, rename)
          const modifyMatch = clause.match(/^(MODIFY|CHANGE)\s+(?:COLUMN\s+)?([`"\w]+)\s+(?:([`"\w]+)\s+)?([A-Za-z0-9_]+(?:\s*\([^)]+\))?)(.*)$/i);
          if (modifyMatch) {
            const op = modifyMatch[1].toUpperCase();
            const oldCol = modifyMatch[2];
            const newCol = op === 'CHANGE' && modifyMatch[3] ? modifyMatch[3] : oldCol;
            const newType = modifyMatch[4].trim();
            const rest = modifyMatch[5] || '';
            const prevCol = prevTable ? prevTable.columns.get(normalizeIdent(oldCol)) : null;

            if (op === 'CHANGE' && normalizeIdent(oldCol) !== normalizeIdent(newCol)) {
              addFinding({
                ruleId: 'RENAME_COLUMN',
                ruleName: 'Column Rename Without Compatibility Strategy',
                severity: 'high',
                line,
                statement: raw,
                manualReview: true,
                explanation: `Renames column "${oldCol}" to "${newCol}" on ${tableName} via CHANGE COLUMN.`,
                impact: 'Running application instances querying the old column name will fail immediately upon deployment.',
                recommendedFix: 'Use an expand-and-contract rollout: add the new column, dual-write from application code, backfill existing rows, switch reads, then drop the old column.',
                rollbackStatus: ROLLBACK_STATUS.INCOMPLETE,
                rollbackNote: 'Renaming back reverses the identifier, but code deployed against the new column name will fail during rollback.',
                rollbackSql: `ALTER TABLE ${tableName} CHANGE COLUMN ${newCol} ${oldCol} ${prevCol ? prevCol.rawType : newType};`,
              });
            }

            if (/\bNOT\s+NULL\b/i.test(rest) && !/\bDEFAULT\b/i.test(rest) && (!prevCol || !prevCol.notNull)) {
              addFinding({
                ruleId: 'SET_NOT_NULL',
                ruleName: 'Changing Column to NOT NULL Without Default',
                severity: 'high',
                line,
                statement: raw,
                manualReview: true,
                explanation: `Modifies "${newCol}" on ${tableName} to NOT NULL without specifying a DEFAULT value.`,
                impact: 'Fails if existing rows contain NULL and may trigger a blocking table copy.',
                recommendedFix: 'Backfill NULL values in batches and test with ALGORITHM=INPLACE or an online schema change tool.',
                rollbackStatus: ROLLBACK_STATUS.AVAILABLE,
                rollbackNote: 'Column can be altered back to NULL, though table lock behavior still applies.',
                rollbackSql: `ALTER TABLE ${tableName} MODIFY COLUMN ${newCol} ${newType} NULL;`,
              });
            }

            if (!prevCol || classifyTypeChange(prevCol.rawType, newType) !== 'same') {
              const changeClass = prevCol ? classifyTypeChange(prevCol.rawType, newType) : 'unknown';
              addFinding({
                ruleId: 'ALTER_COLUMN_TYPE',
                ruleName: 'Column Data Type Modification',
                severity: changeClass === 'widening' ? 'medium' : 'high',
                line,
                statement: raw,
                manualReview: true,
                explanation: prevCol
                  ? `Changes "${oldCol}" on ${tableName} from ${prevCol.rawType} to ${newType} (${changeClass}).`
                  : `Modifies column "${oldCol}" on ${tableName} to ${newType}; verify against existing column definition.`,
                impact: 'Type conversions frequently require a full table copy and can truncate or reject existing data.',
                recommendedFix: 'Verify existing data compatibility and evaluate online schema migration tools for large tables.',
                rollbackStatus: changeClass === 'narrowing' ? ROLLBACK_STATUS.MANUAL : ROLLBACK_STATUS.INCOMPLETE,
                rollbackNote: 'Reversing a type conversion may require a full table copy and cannot restore truncated values.',
                rollbackSql: prevCol
                  ? `ALTER TABLE ${tableName} MODIFY COLUMN ${oldCol} ${prevCol.rawType};`
                  : `-- Verify original definition before reverting ${tableName}.${oldCol}.`,
              });
            }
            continue;
          }

          // 5g. HIGH: RENAME COLUMN / RENAME TO
          const renameColMatch = clause.match(/^RENAME\s+(?:COLUMN\s+)?([`"\w]+)\s+TO\s+([`"\w]+)/i);
          if (renameColMatch && !/^RENAME\s+TO\b/i.test(clause)) {
            const oldCol = renameColMatch[1];
            const newCol = renameColMatch[2];
            addFinding({
              ruleId: 'RENAME_COLUMN',
              ruleName: 'Renaming Column Without Compatibility Strategy',
              severity: 'high',
              line,
              statement: raw,
              manualReview: true,
              explanation: `Renames column "${oldCol}" to "${newCol}" on ${tableName} in place.`,
              impact: 'Breaks zero-downtime deployments: running app replicas, views, ORMs, or downstream ETL pipelines referencing the old name will fail immediately.',
              recommendedFix: 'Adopt a compatibility period: add the new column (or expose a compatibility view), dual-write both columns, backfill, migrate all readers, then drop the legacy column.',
              rollbackStatus: ROLLBACK_STATUS.INCOMPLETE,
              rollbackNote: 'Renaming back restores the old column name, but requires synchronized application rollback to avoid query errors.',
              rollbackSql: `ALTER TABLE ${tableName} RENAME COLUMN ${newCol} TO ${oldCol};`,
            });
            continue;
          }

          const renameTableMatch = clause.match(/^RENAME\s+TO\s+([`"\w.]+)/i);
          if (renameTableMatch) {
            const newTableName = renameTableMatch[1];
            addFinding({
              ruleId: 'RENAME_TABLE',
              ruleName: 'Renaming Table Without Compatibility View',
              severity: 'high',
              line,
              statement: raw,
              manualReview: true,
              explanation: `Renames table ${tableName} to ${newTableName}.`,
              impact: 'Any running service or analytical query referencing the old table name will fail until updated.',
              recommendedFix: 'Create a compatibility view with the previous table name or coordinate a staged dual-write migration.',
              rollbackStatus: ROLLBACK_STATUS.INCOMPLETE,
              rollbackNote: 'Renaming back reverses the table identifier, provided no new code strictly depends on the renamed table.',
              rollbackSql: `ALTER TABLE ${newTableName} RENAME TO ${tableName};`,
            });
            continue;
          }

          // 5h. HIGH: ADD UNIQUE CONSTRAINT
          const addUniqueMatch = clause.match(/^ADD\s+(?:CONSTRAINT\s+([`"\w]+)\s+)?UNIQUE\s*(?:INDEX\s+|KEY\s+)?\(([^)]+)\)/i);
          if (addUniqueMatch) {
            const constraintName = addUniqueMatch[1] || `uq_${tableNorm}`;
            const cols = addUniqueMatch[2].trim();
            addFinding({
              ruleId: 'ADD_UNIQUE_CONSTRAINT',
              ruleName: 'Adding UNIQUE Constraint to Populated Table',
              severity: 'high',
              line,
              statement: raw,
              manualReview: true,
              explanation: `Adds a UNIQUE constraint (${cols}) on ${tableName}.`,
              impact: 'Fails immediately if duplicate values already exist; builds a unique index under a blocking write lock on most database engines.',
              recommendedFix: dialect === 'postgresql'
                ? `Audit and deduplicate (${cols}) first, create a UNIQUE INDEX CONCURRENTLY, then attach it with ALTER TABLE ${tableName} ADD CONSTRAINT ${constraintName} UNIQUE USING INDEX <index_name>.`
                : `Audit and clean duplicate values in (${cols}) first, and verify online DDL lock behavior before executing.`,
              rollbackStatus: ROLLBACK_STATUS.AVAILABLE,
              rollbackNote: 'Constraint can be dropped without losing table rows.',
              rollbackSql: `ALTER TABLE ${tableName} DROP CONSTRAINT ${constraintName};`,
            });
            continue;
          }

          // 5i. MEDIUM: ADD FOREIGN KEY without NOT VALID
          const addFkMatch = clause.match(/^ADD\s+(?:CONSTRAINT\s+([`"\w]+)\s+)?FOREIGN\s+KEY\s*\(([^)]+)\)\s*REFERENCES\s+([`"\w.]+)/i);
          if (addFkMatch) {
            const constraintName = addFkMatch[1] || `fk_${tableNorm}`;
            const cols = addFkMatch[2].trim();
            const refTable = addFkMatch[3].trim();
            const isNotValid = /\bNOT\s+VALID\b/i.test(clause);

            addFinding({
              ruleId: isNotValid ? 'ADD_FK_NOT_VALID' : 'ADD_FOREIGN_KEY',
              ruleName: isNotValid
                ? 'Staged Foreign Key (NOT VALID)'
                : 'Adding Foreign Key Without Checking Existing Data',
              severity: isNotValid ? 'low' : 'medium',
              line,
              statement: raw,
              manualReview: !isNotValid,
              explanation: isNotValid
                ? `Adds foreign key "${constraintName}" on ${tableName}(${cols}) referencing ${refTable} using NOT VALID to avoid a full-table validation lock.`
                : `Adds foreign key "${constraintName}" on ${tableName}(${cols}) referencing ${refTable} with immediate validation.`,
              impact: isNotValid
                ? 'Enforces referential integrity for new writes with minimal lock duration; remember to run VALIDATE CONSTRAINT afterwards.'
                : 'Acquires locks on both child and parent tables while verifying every existing row, and aborts if orphaned keys exist.',
              recommendedFix: isNotValid
                ? `Follow up with ALTER TABLE ${tableName} VALIDATE CONSTRAINT ${constraintName}; once ready, and ensure an index exists on (${cols}).`
                : dialect === 'postgresql'
                  ? `Verify no orphaned rows exist, ensure (${cols}) is indexed, add the constraint with NOT VALID first, then run VALIDATE CONSTRAINT ${constraintName}.`
                  : `Verify no orphaned rows exist and ensure (${cols}) is indexed before adding the foreign key.`,
              rollbackStatus: ROLLBACK_STATUS.AVAILABLE,
              rollbackNote: 'Foreign key constraint can be dropped cleanly without removing table data.',
              rollbackSql: `ALTER TABLE ${tableName} DROP CONSTRAINT ${constraintName};`,
            });
            continue;
          }

          // 5j. MEDIUM: ADD CHECK constraint without NOT VALID
          const addCheckMatch = clause.match(/^ADD\s+(?:CONSTRAINT\s+([`"\w]+)\s+)?CHECK\s*\(/i);
          if (addCheckMatch) {
            const constraintName = addCheckMatch[1] || `chk_${tableNorm}`;
            const isNotValid = /\bNOT\s+VALID\b/i.test(clause);
            addFinding({
              ruleId: isNotValid ? 'ADD_CHECK_NOT_VALID' : 'ADD_CHECK_CONSTRAINT',
              ruleName: isNotValid ? 'Staged CHECK Constraint (NOT VALID)' : 'Blocking CHECK Constraint Validation',
              severity: isNotValid ? 'low' : 'medium',
              line,
              statement: raw,
              manualReview: !isNotValid,
              explanation: isNotValid
                ? `Adds CHECK constraint "${constraintName}" on ${tableName} without scanning existing rows immediately.`
                : `Adds CHECK constraint "${constraintName}" on ${tableName}, scanning all existing rows under a table lock.`,
              impact: isNotValid
                ? 'Low lock impact; validates future writes immediately.'
                : 'Blocks writes while scanning existing rows and aborts if any existing row violates the check predicate.',
              recommendedFix: isNotValid
                ? `Run ALTER TABLE ${tableName} VALIDATE CONSTRAINT ${constraintName}; in a subsequent step.`
                : `Add the constraint with NOT VALID first, then validate in a separate statement using VALIDATE CONSTRAINT.`,
              rollbackStatus: ROLLBACK_STATUS.AVAILABLE,
              rollbackNote: 'CHECK constraint can be dropped safely without altering stored rows.',
              rollbackSql: `ALTER TABLE ${tableName} DROP CONSTRAINT ${constraintName};`,
            });
            continue;
          }

          // 5k. ADD COLUMN (High if NOT NULL without default; Medium if no default / expensive default; Low if explicitly nullable or safe additive)
          const addColMatch = clause.match(/^ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?([`"\w]+)\s+([A-Za-z][A-Za-z0-9_]*(?:\s+VARYING|\s+PRECISION)?(?:\s*\([^)]+\))?)(.*)$/i);
          if (addColMatch && !/^ADD\s+(?:CONSTRAINT|PRIMARY|FOREIGN|UNIQUE|CHECK|INDEX|KEY)\b/i.test(clause)) {
            const colName = addColMatch[1];
            const colType = addColMatch[2].trim();
            const rest = addColMatch[3] || '';
            const isNotNull = /\bNOT\s+NULL\b/i.test(rest);
            const hasDefault = /\bDEFAULT\b/i.test(rest);
            const explicitNull = /\bNULL\b/i.test(rest) && !isNotNull;
            const volatileDefault = /\bDEFAULT\s+(?:NOW|CURRENT_TIMESTAMP|RANDOM|GEN_RANDOM_UUID|UUID_GENERATE|UUID)\s*\(/i.test(rest);

            if (isNotNull && !hasDefault) {
              addFinding({
                ruleId: 'ADD_NOT_NULL_NO_DEFAULT',
                ruleName: 'Adding NOT NULL Column Without Default Value',
                severity: 'high',
                line,
                statement: raw,
                manualReview: false,
                explanation: `Adds NOT NULL column "${colName}" (${colType}) to ${tableName} without a DEFAULT value.`,
                impact: 'Fails immediately on any non-empty table because existing rows have no value for the new NOT NULL column.',
                recommendedFix: `Stage the change: (1) add "${colName}" as nullable, (2) deploy app writes and backfill existing rows in batches, (3) add a NOT NULL constraint using a validated check.`,
                rollbackStatus: ROLLBACK_STATUS.AVAILABLE,
                rollbackNote: `Column can be removed via DROP COLUMN ${colName}. Note that any data written to "${colName}" after deployment would be discarded on rollback.`,
                rollbackSql: `ALTER TABLE ${tableName} DROP COLUMN IF EXISTS ${colName};`,
              });
            } else if (isNotNull && hasDefault && volatileDefault) {
              addFinding({
                ruleId: 'ADD_COL_VOLATILE_DEFAULT',
                ruleName: 'Adding Column With Volatile Default Expression',
                severity: 'medium',
                line,
                statement: raw,
                manualReview: true,
                explanation: `Adds NOT NULL column "${colName}" to ${tableName} with a volatile default function.`,
                impact: 'Volatile defaults (such as UUID or timestamp functions) force a full table rewrite in PostgreSQL and block concurrent queries on large tables.',
                recommendedFix: 'Add the column as nullable, backfill values in batches, and apply the default + NOT NULL constraint afterwards.',
                rollbackStatus: ROLLBACK_STATUS.AVAILABLE,
                rollbackNote: `Reversible via DROP COLUMN ${colName} (discarding values written after rollout).`,
                rollbackSql: `ALTER TABLE ${tableName} DROP COLUMN IF EXISTS ${colName};`,
              });
            } else if (!isNotNull && !hasDefault && !explicitNull) {
              addFinding({
                ruleId: 'ADD_COLUMN_NO_DEFAULT',
                ruleName: 'Adding Column Without Default Value',
                severity: 'medium',
                line,
                statement: raw,
                manualReview: true,
                explanation: `Adds column "${colName}" (${colType}) to ${tableName} without an explicit DEFAULT or NULL specification.`,
                impact: 'Existing rows will contain NULL for this column. Application readers expecting non-null values or strict SQL modes may encounter runtime errors.',
                recommendedFix: `Make nullability explicit (${colName} ${colType} NULL) or specify a safe constant DEFAULT value and ensure application code handles NULL gracefully.`,
                rollbackStatus: ROLLBACK_STATUS.AVAILABLE,
                rollbackNote: `Reversible via DROP COLUMN ${colName}. Any values inserted after rollout will not be preserved on rollback.`,
                rollbackSql: `ALTER TABLE ${tableName} DROP COLUMN IF EXISTS ${colName};`,
              });
            } else {
              addFinding({
                ruleId: 'ADD_NULLABLE_COLUMN',
                ruleName: 'Non-Destructive Additive Column',
                severity: 'low',
                line,
                statement: raw,
                manualReview: false,
                explanation: `Adds column "${colName}" (${colType}) to ${tableName} in a non-destructive manner.`,
                impact: 'Metadata-only operation in modern PostgreSQL/MySQL versions when nullable or using a constant default; briefly acquires a metadata lock.',
                recommendedFix: 'Set a short lock_timeout during deployment so the brief metadata lock cannot queue behind long-running queries.',
                rollbackStatus: ROLLBACK_STATUS.AVAILABLE,
                rollbackNote: `Can be reversed with ALTER TABLE ${tableName} DROP COLUMN ${colName}; (values written after rollout will be lost).`,
                rollbackSql: `ALTER TABLE ${tableName} DROP COLUMN IF EXISTS ${colName};`,
              });
            }
            continue;
          }

          // 5l. MEDIUM: Changing Default Value (SET DEFAULT / DROP DEFAULT)
          const defaultMatch = clause.match(/^ALTER\s+(?:COLUMN\s+)?([`"\w]+)\s+(SET\s+DEFAULT\s+.+|DROP\s+DEFAULT)/i);
          if (defaultMatch) {
            const colName = defaultMatch[1];
            addFinding({
              ruleId: 'CHANGE_DEFAULT_VALUE',
              ruleName: 'Altering Column Default Value',
              severity: 'medium',
              line,
              statement: raw,
              manualReview: true,
              explanation: `Modifies the default value behavior for "${colName}" on ${tableName}.`,
              impact: 'Applies only to future INSERT statements; existing rows keep prior values, and dropping a default on a NOT NULL column can cause inserts omitting the column to fail.',
              recommendedFix: 'Verify that all application insert paths explicitly populate this column if dropping a default, or backfill existing rows if consistent values are expected.',
              rollbackStatus: ROLLBACK_STATUS.INCOMPLETE,
              rollbackNote: 'Restoring the previous default affects only future inserts and does not revert rows inserted during the rollout window.',
              rollbackSql: `-- Restore prior DEFAULT for ${tableName}.${colName} if needed.`,
            });
            continue;
          }

          // 5m. MEDIUM: Expensive table alterations (SET TABLESPACE, ENABLE TRIGGER, FORCE)
          if (/\b(?:SET\s+TABLESPACE|ENABLE\s+TRIGGER|SET\s+LOGGED|SET\s+UNLOGGED|ADD\s+GENERATED)\b/i.test(clause)) {
            addFinding({
              ruleId: 'EXPENSIVE_TABLE_ALTERATION',
              ruleName: 'Potentially Expensive Table Alteration',
              severity: 'medium',
              line,
              statement: raw,
              manualReview: true,
              explanation: `Executes a storage- or trigger-level alteration on ${tableName}.`,
              impact: 'May rewrite table files, stall replication, or require an exclusive table lock proportional to table size.',
              recommendedFix: 'Benchmark duration and lock behavior on a production-sized staging clone before scheduling execution.',
              rollbackStatus: ROLLBACK_STATUS.INCOMPLETE,
              rollbackNote: 'Reversing storage-level changes can incur the same table rewrite cost and downtime.',
              rollbackSql: `-- Manual review required to reverse alteration on ${tableName}.`,
            });
            continue;
          }

          // 5n. LOW: VALIDATE CONSTRAINT
          if (/^VALIDATE\s+CONSTRAINT\b/i.test(clause)) {
            addFinding({
              ruleId: 'VALIDATE_CONSTRAINT',
              ruleName: 'Safe Online Constraint Validation',
              severity: 'low',
              line,
              statement: raw,
              manualReview: false,
              explanation: `Validates an existing NOT VALID constraint on ${tableName} using a SHARE UPDATE EXCLUSIVE lock that permits concurrent reads and writes.`,
              impact: 'Minimal blocking impact; scans the table to verify existing rows satisfy the constraint.',
              recommendedFix: 'Monitor I/O utilization during validation on very large tables.',
              rollbackStatus: ROLLBACK_STATUS.AVAILABLE,
              rollbackNote: 'Validation is metadata/verification only; no schema rollback is required unless dropping the constraint.',
              rollbackSql: `-- No rollback required for VALIDATE CONSTRAINT on ${tableName}.`,
            });
            continue;
          }
        }
        continue;
      }

      // 6. CREATE [UNIQUE] INDEX
      const createIdxMatch = clean.match(
        /^CREATE\s+(UNIQUE\s+)?INDEX\s+(CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?([`"\w.]+)?\s*ON\s+(?:ONLY\s+)?([`"\w.]+)/i
      );
      if (createIdxMatch) {
        const isUnique = Boolean(createIdxMatch[1]);
        const isConcurrent = Boolean(createIdxMatch[2]) || /\bALGORITHM\s*=\s*INPLACE\b/i.test(clean);
        const idxName = (createIdxMatch[3] || 'unnamed_index').trim();
        const tableName = createIdxMatch[4].trim();

        if (isUnique && !isConcurrent) {
          addFinding({
            ruleId: 'BLOCKING_UNIQUE_INDEX',
            ruleName: 'Blocking UNIQUE Index Creation',
            severity: 'high',
            line,
            statement: raw,
            manualReview: true,
            explanation: `Creates UNIQUE index "${idxName}" on ${tableName} without non-blocking concurrency options.`,
            impact: 'Blocks writes (INSERT/UPDATE/DELETE) on the table for the entire index build and fails if duplicate rows exist.',
            recommendedFix: dialect === 'postgresql'
              ? `Check for duplicates first, then run CREATE UNIQUE INDEX CONCURRENTLY ${idxName} ON ${tableName} (...) outside a transaction block.`
              : `Audit duplicates first and use ALGORITHM=INPLACE, LOCK=NONE where supported.`,
            rollbackStatus: ROLLBACK_STATUS.AVAILABLE,
            rollbackNote: 'Index can be dropped without affecting table data.',
            rollbackSql: dialect === 'postgresql'
              ? `DROP INDEX CONCURRENTLY IF EXISTS ${idxName};`
              : `DROP INDEX ${idxName} ON ${tableName};`,
          });
        } else if (isUnique && isConcurrent) {
          addFinding({
            ruleId: 'UNIQUE_INDEX_CONCURRENT',
            ruleName: 'UNIQUE Index on Existing Table (Check Duplicates)',
            severity: 'high',
            line,
            statement: raw,
            manualReview: true,
            explanation: `Creates UNIQUE index "${idxName}" concurrently on ${tableName}. While non-blocking, uniqueness enforcement can still fail on populated tables.`,
            impact: 'Fails and leaves an INVALID index behind if duplicate values exist in production rows.',
            recommendedFix: 'Run a duplicate-detection query beforehand and verify pg_index.indisvalid after creation.',
            rollbackStatus: ROLLBACK_STATUS.AVAILABLE,
            rollbackNote: 'Index can be dropped concurrently without data loss.',
            rollbackSql: `DROP INDEX CONCURRENTLY IF EXISTS ${idxName};`,
          });
        } else if (!isConcurrent) {
          addFinding({
            ruleId: 'BLOCKING_INDEX',
            ruleName: 'Potentially Blocking Index Creation',
            severity: 'high',
            line,
            statement: raw,
            manualReview: true,
            explanation: `Creates index "${idxName}" on ${tableName} without ${dialect === 'mysql' ? 'explicit online DDL options (ALGORITHM=INPLACE, LOCK=NONE)' : 'CONCURRENTLY'}.`,
            impact: 'Acquires a SHARE lock that blocks all writes to the table until index construction completes, causing request timeouts on large tables.',
            recommendedFix: dialect === 'postgresql'
              ? `Use CREATE INDEX CONCURRENTLY ${idxName} ON ${tableName} (...) outside a transaction block.`
              : dialect === 'mysql'
                ? `Specify ALGORITHM=INPLACE, LOCK=NONE or use an online schema tool if the table is large.`
                : `Use your database engine's non-blocking / online index creation syntax.`,
            rollbackStatus: ROLLBACK_STATUS.AVAILABLE,
            rollbackNote: 'Index can be removed with DROP INDEX without losing table data.',
            rollbackSql: dialect === 'postgresql'
              ? `DROP INDEX CONCURRENTLY IF EXISTS ${idxName};`
              : `DROP INDEX ${idxName} ON ${tableName};`,
          });
        } else {
          addFinding({
            ruleId: 'SAFE_CONCURRENT_INDEX',
            ruleName: 'Non-Blocking Index Creation',
            severity: 'low',
            line,
            statement: raw,
            manualReview: false,
            explanation: `Creates index "${idxName}" on ${tableName} using non-blocking index build syntax.`,
            impact: 'Allows concurrent reads and writes while building the index (note: CONCURRENTLY cannot execute inside a transaction block).',
            recommendedFix: 'Verify the index status after deployment to confirm it did not become INVALID.',
            rollbackStatus: ROLLBACK_STATUS.AVAILABLE,
            rollbackNote: 'Reversible via DROP INDEX CONCURRENTLY without affecting stored data.',
            rollbackSql: `DROP INDEX CONCURRENTLY IF EXISTS ${idxName};`,
          });
        }
        continue;
      }

      // 7. MEDIUM: DROP INDEX
      const dropIdxMatch = clean.match(/^DROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?([`"\w.]+)/i);
      if (dropIdxMatch) {
        const idxName = dropIdxMatch[1];
        const isConcurrent = /\bCONCURRENTLY\b/i.test(clean);
        addFinding({
          ruleId: 'DROP_INDEX',
          ruleName: 'Removing Database Index',
          severity: 'medium',
          line,
          statement: raw,
          manualReview: true,
          explanation: `Drops index "${idxName}"${isConcurrent ? ' concurrently' : ' without CONCURRENTLY'}.`,
          impact: 'Queries relying on this index may fall back to sequential scans, causing latency spikes and CPU exhaustion. Dropping without CONCURRENTLY can also lock the table.',
          recommendedFix: dialect === 'postgresql'
            ? `Confirm zero index scans via pg_stat_user_indexes over a full traffic cycle, and drop using DROP INDEX CONCURRENTLY IF EXISTS ${idxName};.`
            : `Verify query plans and index usage statistics before removing "${idxName}".`,
          rollbackStatus: ROLLBACK_STATUS.INCOMPLETE,
          rollbackNote: 'Recreating a dropped index on a large table can take significant time and I/O under production traffic.',
          rollbackSql: `-- Recreate ${idxName} using its prior CREATE INDEX CONCURRENTLY definition.`,
        });
        continue;
      }

      // 8. MEDIUM: VACUUM FULL / CLUSTER
      if (/^(?:VACUUM\s+FULL|CLUSTER)\b/i.test(clean)) {
        addFinding({
          ruleId: 'EXCLUSIVE_MAINTENANCE_OP',
          ruleName: 'Blocking Table Rewrite Operation',
          severity: 'medium',
          line,
          statement: raw,
          manualReview: true,
          explanation: 'Executes VACUUM FULL or CLUSTER, which rewrites the entire table into a new disk file.',
          impact: 'Holds an ACCESS EXCLUSIVE lock blocking all reads and writes for the entire duration and requires up to 2x free disk space.',
          recommendedFix: 'Use pg_repack or standard non-blocking autovacuum instead of running VACUUM FULL / CLUSTER in a deployment migration.',
          rollbackStatus: ROLLBACK_STATUS.INCOMPLETE,
          rollbackNote: 'Physical storage rewrite cannot be undone instantly; wait for completion or cancel during maintenance window.',
          rollbackSql: '-- No reverse DDL; avoid running inside online migrations.',
        });
        continue;
      }

      // 9. LOW: COMMENT ON
      if (/^COMMENT\s+ON\b/i.test(clean)) {
        addFinding({
          ruleId: 'METADATA_COMMENT',
          ruleName: 'Schema Metadata Comment',
          severity: 'low',
          line,
          statement: raw,
          manualReview: false,
          explanation: 'Updates catalog documentation comments without touching table data or constraints.',
          impact: 'Non-destructive metadata update with negligible operational risk.',
          recommendedFix: 'No action required.',
          rollbackStatus: ROLLBACK_STATUS.AVAILABLE,
          rollbackNote: 'Comment can be cleared or reverted with another COMMENT ON statement.',
          rollbackSql: '-- Revert comment text via COMMENT ON ... IS NULL;',
        });
        continue;
      }

      // 10. LOW: CREATE TABLE (additive)
      const createTableMatch = clean.match(/^CREATE\s+(?:UNLOGGED\s+|TEMPORARY\s+|TEMP\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([`"\w.]+)/i);
      if (createTableMatch) {
        const tName = createTableMatch[1];
        if (!prevTables.has(normalizeIdent(tName))) {
          addFinding({
            ruleId: 'CREATE_TABLE',
            ruleName: 'Additive New Table Creation',
            severity: 'low',
            line,
            statement: raw,
            manualReview: false,
            explanation: `Creates new table ${tName}.`,
            impact: 'Non-destructive additive change; does not affect existing tables or active queries.',
            recommendedFix: 'Ensure a primary key is defined and use IF NOT EXISTS if idempotent reruns are expected.',
            rollbackStatus: ROLLBACK_STATUS.AVAILABLE,
            rollbackNote: `Rollback may use DROP TABLE IF EXISTS ${tName}; (any rows inserted after deployment would be lost).`,
            rollbackSql: `DROP TABLE IF EXISTS ${tName};`,
          });
        }
        continue;
      }
    }

    // ------------------------------------------------------------------
    // B. Declarative Schema-to-Schema Comparison (when both editors have CREATE TABLE)
    // ------------------------------------------------------------------
    if (prevTables.size > 0 && newTables.size > 0) {
      for (const [tName, prevT] of prevTables.entries()) {
        const newT = newTables.get(tName);
        if (!newT) {
          addFinding({
            ruleId: 'SCHEMA_DIFF_DROPPED_TABLE',
            ruleName: 'Table Removed Between Schemas',
            severity: 'critical',
            line: prevT.statement.startLine,
            statement: `-- Table "${tName}" present in Previous Schema, absent in New Schema\n${prevT.statement.raw}`,
            manualReview: true,
            explanation: `Table "${tName}" exists in the previous schema but is missing from the new schema definition.`,
            impact: 'If applied by a declarative schema diff tool, this will generate a DROP TABLE statement and destroy all table data.',
            recommendedFix: 'Verify whether this table removal is intentional. Take a verified backup before applying declarative drop plans.',
            rollbackStatus: ROLLBACK_STATUS.MANUAL,
            rollbackNote: 'Recreating the table schema cannot recover rows deleted when the table is dropped.',
            rollbackSql: `-- Manual recovery required: restore table ${tName} from backup.`,
          });
          continue;
        }

        // Compare primary keys
        const prevPk = prevT.primaryKey.join(',');
        const newPk = newT.primaryKey.join(',');
        if (prevPk !== newPk && (prevPk || newPk)) {
          addFinding({
            ruleId: 'SCHEMA_DIFF_PK_CHANGE',
            ruleName: 'Primary Key Changed Between Schemas',
            severity: 'critical',
            line: newT.statement.startLine,
            statement: newT.statement.raw,
            manualReview: false,
            explanation: `Primary key on "${tName}" changed from (${prevPk || 'none'}) to (${newPk || 'none'}).`,
            impact: 'Rebuilding a primary key locks the table exclusively, rewrites indexes, and can break foreign key references and replication.',
            recommendedFix: 'Execute primary key redesigns using a shadow-table migration and atomic swap rather than an in-place alteration.',
            rollbackStatus: ROLLBACK_STATUS.MANUAL,
            rollbackNote: 'Reversing a primary key change requires re-validating old key uniqueness and taking another exclusive lock.',
            rollbackSql: `-- Manual recovery required: restore primary key (${prevPk}) on ${tName}.`,
          });
        }

        // Compare columns
        for (const [colName, prevCol] of prevT.columns.entries()) {
          const newCol = newT.columns.get(colName);
          if (!newCol) {
            addFinding({
              ruleId: 'SCHEMA_DIFF_DROPPED_COLUMN',
              ruleName: 'Column Removed Between Schemas',
              severity: 'critical',
              line: newT.statement.startLine,
              statement: `-- Column "${tName}.${colName}" (${prevCol.rawType}) removed in New Schema`,
              manualReview: true,
              explanation: `Column "${colName}" on table "${tName}" was removed between the previous and new schema definitions.`,
              impact: 'Declarative migration tools will emit DROP COLUMN, permanently destroying stored values.',
              recommendedFix: 'Confirm no code reads this column, archive data if required, or verify whether this was an unintended rename.',
              rollbackStatus: ROLLBACK_STATUS.MANUAL,
              rollbackNote: 'Re-adding the column cannot restore deleted data; recovery requires a backup.',
              rollbackSql: `-- Manual recovery required: ALTER TABLE ${tName} ADD COLUMN ${colName} ${prevCol.rawType}; -- empty column only`,
            });
            continue;
          }

          // Nullable -> NOT NULL
          if (!prevCol.notNull && newCol.notNull && !newCol.hasDefault) {
            addFinding({
              ruleId: 'SCHEMA_DIFF_NOT_NULL',
              ruleName: 'Column Tightened to NOT NULL Without Default',
              severity: 'high',
              line: newT.statement.startLine,
              statement: `-- ${tName}.${colName}: NULL -> NOT NULL (${newCol.rawType})`,
              manualReview: true,
              explanation: `Column "${colName}" on "${tName}" changed from nullable to NOT NULL without a default value.`,
              impact: 'Fails if existing rows contain NULL values and may acquire an exclusive scan lock.',
              recommendedFix: 'Backfill existing NULL values and use a staged NOT VALID check constraint before setting NOT NULL.',
              rollbackStatus: ROLLBACK_STATUS.AVAILABLE,
              rollbackNote: 'Nullability constraint can be relaxed via DROP NOT NULL.',
              rollbackSql: `ALTER TABLE ${tName} ALTER COLUMN ${colName} DROP NOT NULL;`,
            });
          }

          // Data type change
          const typeClass = classifyTypeChange(prevCol.rawType, newCol.rawType);
          if (typeClass !== 'same') {
            addFinding({
              ruleId: 'SCHEMA_DIFF_TYPE_CHANGE',
              ruleName: typeClass === 'narrowing' ? 'Narrowing Column Type Between Schemas' : 'Column Data Type Changed Between Schemas',
              severity: typeClass === 'widening' ? 'medium' : 'high',
              line: newT.statement.startLine,
              statement: `-- ${tName}.${colName}: ${prevCol.rawType} -> ${newCol.rawType}`,
              manualReview: true,
              explanation: `Column "${colName}" on "${tName}" changed type from ${prevCol.rawType} to ${newCol.rawType} (${typeClass}).`,
              impact: 'May cause a full table rewrite lock, value truncation, or cast errors on populated rows.',
              recommendedFix: 'Validate existing data bounds and consider an expand-and-contract column migration for large tables.',
              rollbackStatus: typeClass === 'narrowing' ? ROLLBACK_STATUS.MANUAL : ROLLBACK_STATUS.INCOMPLETE,
              rollbackNote: 'Reversing a narrowed data type cannot restore truncated precision.',
              rollbackSql: `ALTER TABLE ${tName} ALTER COLUMN ${colName} TYPE ${prevCol.rawType};`,
            });
          }
        }

        // Newly added columns in declarative schema
        for (const [colName, newCol] of newT.columns.entries()) {
          if (prevT.columns.has(colName)) continue;
          if (newCol.notNull && !newCol.hasDefault) {
            addFinding({
              ruleId: 'SCHEMA_DIFF_ADD_NOT_NULL',
              ruleName: 'New NOT NULL Column Without Default',
              severity: 'high',
              line: newT.statement.startLine,
              statement: `-- Added ${tName}.${colName} ${newCol.rawType} NOT NULL`,
              manualReview: false,
              explanation: `New column "${colName}" on "${tName}" is NOT NULL without a default value.`,
              impact: 'Fails when applied to a populated table.',
              recommendedFix: 'Add the column as nullable first, backfill existing rows, then enforce NOT NULL.',
              rollbackStatus: ROLLBACK_STATUS.AVAILABLE,
              rollbackNote: `Reversible via DROP COLUMN ${colName}.`,
              rollbackSql: `ALTER TABLE ${tName} DROP COLUMN IF EXISTS ${colName};`,
            });
          } else {
            addFinding({
              ruleId: 'SCHEMA_DIFF_ADD_COLUMN',
              ruleName: 'Additive Column in New Schema',
              severity: 'low',
              line: newT.statement.startLine,
              statement: `-- Added ${tName}.${colName} ${newCol.rawType}`,
              manualReview: false,
              explanation: `Adds non-destructive column "${colName}" to "${tName}".`,
              impact: 'Minimal impact on existing rows.',
              recommendedFix: 'Ensure application handles default/null values as expected.',
              rollbackStatus: ROLLBACK_STATUS.AVAILABLE,
              rollbackNote: `Reversible via DROP COLUMN ${colName}.`,
              rollbackSql: `ALTER TABLE ${tName} DROP COLUMN IF EXISTS ${colName};`,
            });
          }
        }
      }
    }

    // ------------------------------------------------------------------
    // C. Strict Mode Additional Checks
    // ------------------------------------------------------------------
    if (strictMode && ddlCount >= 2 && !hasTransactionControl && !hasConcurrentOp) {
      addFinding({
        ruleId: 'MISSING_TRANSACTION_WRAPPER',
        ruleName: 'Multi-Statement DDL Without Explicit Transaction',
        severity: 'medium',
        line: 1,
        statement: `-- ${ddlCount} DDL statements detected without BEGIN / COMMIT`,
        manualReview: true,
        explanation: 'Strict review mode detected multiple DDL statements without an explicit BEGIN / COMMIT transaction wrapper.',
        impact: 'If a later statement fails, earlier statements may remain partially applied unless your migration runner wraps execution automatically.',
        recommendedFix: 'Confirm whether your migration runner wraps scripts in a transaction or add explicit BEGIN; ... COMMIT; boundaries (note: PostgreSQL CONCURRENTLY cannot run inside a transaction).',
        rollbackStatus: ROLLBACK_STATUS.INCOMPLETE,
        rollbackNote: 'Partial failures require inspecting which statements succeeded before manually rolling back.',
        rollbackSql: '-- Verify migration runner transactionality before running.',
      });
    }

    // Sort findings by severity (Critical -> High -> Medium -> Low), then line number
    findings.sort((a, b) => {
      const sDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
      if (sDiff !== 0) return sDiff;
      return (a.line || 0) - (b.line || 0);
    });

    // Compute counts, heuristic score, classification, verdict, rollback posture
    const counts = { critical: 0, high: 0, medium: 0, low: 0 };
    for (const f of findings) {
      counts[f.severity] += 1;
    }

    const score = computeRiskScore(counts);
    const classification = classifyRisk(score, counts);
    const verdict = determineVerdict(classification, counts);
    const rollbackSummary = summarizeRollback(findings);
    const recommendations = buildRecommendations(findings, dialect);
    const diff = DiffEngine.compare(prevStmts, newStmts);

    return {
      id: `MG-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
      name: migrationName || `migration_${formatFileDate(new Date())}.sql`,
      project,
      dialect,
      strictMode,
      timestamp: new Date().toISOString(),
      prevSql: prevSql || '',
      newSql: newSql || '',
      statementCount: newStmts.length,
      score,
      classification,
      verdict,
      counts,
      findings,
      recommendations,
      rollbackSummary,
      diff,
    };
  },
};

function computeRiskScore(counts) {
  let score = 0;
  if (counts.critical > 0) {
    score += 48 + Math.min(37, (counts.critical - 1) * 18);
  }
  if (counts.high > 0) {
    score += 24 + Math.min(28, (counts.high - 1) * 12);
  }
  if (counts.medium > 0) {
    score += 11 + Math.min(18, (counts.medium - 1) * 6);
  }
  if (counts.low > 0) {
    score += Math.min(8, 2 + (counts.low - 1) * 1);
  }
  return Math.max(0, Math.min(100, Math.round(score)));
}

function classifyRisk(score, counts) {
  if (counts.critical > 0 || score >= 75) return 'critical';
  if (counts.high > 0 || score >= 45) return 'high';
  if (counts.medium > 0 || score >= 20) return 'medium';
  return 'low';
}

function determineVerdict(classification, counts) {
  if (classification === 'critical') return 'Critical migration — manual review required';
  if (classification === 'high') return 'High-risk migration';
  if (classification === 'medium') return 'Review recommended';
  if (counts.low === 0) return 'No major issues detected';
  return 'No major issues detected';
}

function summarizeRollback(findings) {
  let available = 0;
  let incomplete = 0;
  let manual = 0;

  for (const f of findings) {
    if (f.rollbackStatus === ROLLBACK_STATUS.MANUAL) manual += 1;
    else if (f.rollbackStatus === ROLLBACK_STATUS.INCOMPLETE) incomplete += 1;
    else available += 1;
  }

  let overallStatus = ROLLBACK_STATUS.AVAILABLE;
  let overallNote = 'All detected changes have plausible inverse DDL statements. Verify data written after deployment before rolling back.';

  if (manual > 0) {
    overallStatus = ROLLBACK_STATUS.MANUAL;
    overallNote = `${manual} operation${manual > 1 ? 's require' : ' requires'} manual backup or point-in-time recovery. Reverse SQL statements alone cannot restore destroyed or truncated data.`;
  } else if (incomplete > 0) {
    overallStatus = ROLLBACK_STATUS.INCOMPLETE;
    overallNote = `${incomplete} operation${incomplete > 1 ? 's have' : ' has'} incomplete automated rollback paths due to lock contention, compatibility windows, or non-retroactive defaults.`;
  }

  const draftLines = [
    '-- Draft Rollback Assessment Script (Generated by MigrationGuard)',
    '-- WARNING: Static reverse SQL cannot restore deleted, truncated, or coerced data.',
    '',
  ];

  // Reverse execution order for rollback
  const reversed = [...findings].reverse();
  if (reversed.length === 0) {
    draftLines.push('-- No schema changes requiring rollback statements were detected.');
  } else {
    for (const f of reversed) {
      draftLines.push(`-- [${f.rollbackStatus}] ${f.ruleName} (Line ${f.line || 1})`);
      draftLines.push(f.rollbackSql || '-- Manual verification required.');
      draftLines.push('');
    }
  }

  return {
    overallStatus,
    overallNote,
    available,
    incomplete,
    manual,
    draftSql: draftLines.join('\n').trim(),
  };
}

function buildRecommendations(findings, dialect) {
  const recs = [];
  const added = new Set();

  const pushRec = (key, priority, title, description) => {
    if (added.has(key)) return;
    added.add(key);
    recs.push({ key, priority, title, description });
  };

  const ruleIds = new Set(findings.map((f) => f.ruleId));

  if (
    ruleIds.has('DROP_TABLE') ||
    ruleIds.has('TRUNCATE_TABLE') ||
    ruleIds.has('DROP_COLUMN') ||
    ruleIds.has('DROP_DATABASE_OR_SCHEMA') ||
    ruleIds.has('UNBOUNDED_DELETE') ||
    ruleIds.has('SCHEMA_DIFF_DROPPED_TABLE') ||
    ruleIds.has('SCHEMA_DIFF_DROPPED_COLUMN')
  ) {
    pushRec(
      'backup',
      'Critical',
      'Create a verified database backup before destructive changes',
      'Take a tested snapshot or point-in-time recovery checkpoint and confirm restoration procedures before executing DROP, TRUNCATE, or unbounded DELETE statements.'
    );
  }

  if (ruleIds.has('DROP_PRIMARY_KEY') || ruleIds.has('ADD_PRIMARY_KEY') || ruleIds.has('SCHEMA_DIFF_PK_CHANGE')) {
    pushRec(
      'pk-shadow',
      'Critical',
      'Use a shadow-table strategy for primary key modifications',
      'Avoid altering primary keys in place on large production tables. Create a replacement table with the target key, dual-write and backfill in batches, validate parity, and perform an atomic swap.'
    );
  }

  if (ruleIds.has('SET_NOT_NULL') || ruleIds.has('ADD_NOT_NULL_NO_DEFAULT') || ruleIds.has('SCHEMA_DIFF_NOT_NULL') || ruleIds.has('SCHEMA_DIFF_ADD_NOT_NULL')) {
    pushRec(
      'staged-not-null',
      'High',
      'Use a staged migration for NOT NULL constraints',
      dialect === 'postgresql'
        ? 'Add columns as nullable first, backfill existing rows in bounded batches, add a CHECK (col IS NOT NULL) NOT VALID constraint, run VALIDATE CONSTRAINT, and finally apply SET NOT NULL.'
        : 'Add columns as nullable first, deploy application writes, backfill existing rows in batches, and apply NOT NULL only after confirming zero NULL rows.'
    );
  }

  if (ruleIds.has('ADD_UNIQUE_CONSTRAINT') || ruleIds.has('UNIQUE_INDEX_CONCURRENT') || ruleIds.has('BLOCKING_UNIQUE_INDEX')) {
    pushRec(
      'dedupe-unique',
      'High',
      'Audit and backfill duplicates before adding uniqueness constraints',
      'Run a GROUP BY ... HAVING COUNT(*) > 1 check against production replicas to resolve duplicate records before creating UNIQUE constraints or indexes.'
    );
  }

  if (ruleIds.has('RENAME_COLUMN') || ruleIds.has('RENAME_TABLE')) {
    pushRec(
      'compat-period',
      'High',
      'Use a compatibility period when renaming columns or tables',
      'Deploy an expand-and-contract transition (new column/view + dual-write + backfill + read switch) so active application instances do not break during rolling deployments.'
    );
  }

  if (ruleIds.has('BLOCKING_INDEX') || ruleIds.has('BLOCKING_UNIQUE_INDEX')) {
    pushRec(
      'non-blocking-index',
      'High',
      'Use non-blocking index creation where supported',
      dialect === 'postgresql'
        ? 'Replace CREATE INDEX with CREATE INDEX CONCURRENTLY executed outside a transaction block to prevent write stalls on production tables.'
        : 'Use online DDL flags (such as ALGORITHM=INPLACE, LOCK=NONE in MySQL) or an online schema migration tool for large tables.'
    );
  }

  if (ruleIds.has('ALTER_COLUMN_TYPE') || ruleIds.has('SCHEMA_DIFF_TYPE_CHANGE')) {
    pushRec(
      'type-validation',
      'High',
      'Verify value bounds before changing column data types',
      'Query MIN/MAX values and string lengths in production before narrowing or converting data types to prevent overflow errors, truncation, or extended table-rewrite locks.'
    );
  }

  if (ruleIds.has('ADD_FOREIGN_KEY') || ruleIds.has('ADD_CHECK_CONSTRAINT')) {
    pushRec(
      'not-valid-constraints',
      'Medium',
      'Validate existing data before enforcing foreign key or check constraints',
      dialect === 'postgresql'
        ? 'Check for orphaned references, index the referencing column, add constraints with NOT VALID, and run VALIDATE CONSTRAINT in a separate step.'
        : 'Query for orphaned foreign keys and index the referencing column before adding the constraint to minimize lock contention.'
    );
  }

  if (ruleIds.has('DROP_INDEX')) {
    pushRec(
      'verify-index-usage',
      'Medium',
      'Confirm index is unused across a full traffic cycle before dropping',
      'Inspect database index scan statistics (including weekly batch/reporting jobs) before removing an index, and keep the CREATE INDEX definition ready for rapid recreation.'
    );
  }

  if (ruleIds.has('ADD_COLUMN_NO_DEFAULT') || ruleIds.has('CHANGE_DEFAULT_VALUE')) {
    pushRec(
      'explicit-defaults',
      'Medium',
      'Verify null handling and default values across application readers',
      'Confirm how existing rows behave when defaults change or are omitted, and ensure ORM models tolerate NULL values during rolling deployments.'
    );
  }

  if (findings.length > 0) {
    pushRec(
      'lock-timeout',
      'Low',
      'Configure lock_timeout and test on a production-sized staging clone',
      'Run the migration against recent anonymized production data with a short lock_timeout (e.g., 2s–5s) so blocked DDL fails safely instead of queueing application traffic.'
    );
  } else {
    pushRec(
      'baseline-safe',
      'Low',
      'Verify script in staging before production rollout',
      'No static risk patterns were triggered, but always validate migration timing, permissions, and lock behavior in a staging environment.'
    );
  }

  return recs;
}

/* ============================================================================
   5. Statement-Aware Migration Diff Engine
   ============================================================================ */

const DESTRUCTIVE_DIFF_RE = /\b(DROP\s+TABLE|TRUNCATE\b|DROP\s+COLUMN|DROP\s+DATABASE|DROP\s+SCHEMA|DROP\s+PRIMARY\s+KEY|DROP\s+CONSTRAINT\s+[`"\w]*(?:pkey|pk)|DELETE\s+FROM\s+[`"\w.]+\s*$)/i;

const DiffEngine = {
  getStatementKey(stmt) {
    const clean = stmt.clean;
    let m = clean.match(/^CREATE\s+(?:UNLOGGED\s+|TEMPORARY\s+|TEMP\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([`"\w.]+)/i);
    if (m) return `TABLE:${normalizeIdent(m[1])}`;

    m = clean.match(/^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?([`"\w.]+)/i);
    if (m) return `INDEX:${normalizeIdent(m[1])}`;

    m = clean.match(/^CREATE\s+(?:OR\s+REPLACE\s+)?VIEW\s+([`"\w.]+)/i);
    if (m) return `VIEW:${normalizeIdent(m[1])}`;

    return `RAW:${clean.toUpperCase()}`;
  },

  compare(prevStmts, newStmts) {
    const entries = [];

    if (prevStmts.length === 0) {
      for (const s of newStmts) {
        entries.push({
          type: 'added',
          label: `Statement #${s.index} (Line ${s.startLine})`,
          oldRaw: '',
          newRaw: s.raw,
          destructive: DESTRUCTIVE_DIFF_RE.test(s.clean),
        });
      }
      return entries;
    }

    const prevMap = new Map();
    for (const s of prevStmts) {
      const key = DiffEngine.getStatementKey(s);
      if (!prevMap.has(key)) prevMap.set(key, []);
      prevMap.get(key).push(s);
    }

    const matchedPrevIds = new Set();

    for (const nStmt of newStmts) {
      const key = DiffEngine.getStatementKey(nStmt);
      const candidates = prevMap.get(key);
      if (candidates && candidates.length > 0) {
        const pStmt = candidates.shift();
        matchedPrevIds.add(pStmt.index);

        const same = pStmt.clean.toUpperCase() === nStmt.clean.toUpperCase();
        if (same) {
          entries.push({
            type: 'unchanged',
            label: `${key.startsWith('RAW:') ? `Statement #${nStmt.index}` : key} (Line ${nStmt.startLine})`,
            oldRaw: pStmt.raw,
            newRaw: nStmt.raw,
            destructive: false,
          });
        } else {
          entries.push({
            type: 'modified',
            label: `${key} (Modified · Line ${nStmt.startLine})`,
            oldRaw: pStmt.raw,
            newRaw: nStmt.raw,
            destructive: DESTRUCTIVE_DIFF_RE.test(nStmt.clean),
          });
        }
      } else {
        entries.push({
          type: 'added',
          label: `Added Statement (Line ${nStmt.startLine})`,
          oldRaw: '',
          newRaw: nStmt.raw,
          destructive: DESTRUCTIVE_DIFF_RE.test(nStmt.clean),
        });
      }
    }

    // Any unmatched statements from previous SQL are removed
    for (const pStmt of prevStmts) {
      if (matchedPrevIds.has(pStmt.index)) continue;
      const isTableDef = /^CREATE\s+(?:UNLOGGED\s+|TEMPORARY\s+|TEMP\s+)?TABLE\b/i.test(pStmt.clean);
      // Only treat as destructive removal when both sides are declarative schemas (newStmts has CREATE TABLE)
      const newHasCreateTable = newStmts.some((s) => /^CREATE\s+(?:UNLOGGED\s+|TEMPORARY\s+|TEMP\s+)?TABLE\b/i.test(s.clean));
      entries.push({
        type: 'removed',
        label: `Removed From Previous (Line ${pStmt.startLine})`,
        oldRaw: pStmt.raw,
        newRaw: '',
        destructive: isTableDef && newHasCreateTable,
      });
    }

    return entries;
  },
};

/* ============================================================================
   6. Report Export (Markdown, JSON, Clipboard)
   ============================================================================ */

const Exporter = {
  toMarkdown(report) {
    const lines = [
      `# MigrationGuard Analysis Report: ${report.name}`,
      '',
      `- **Project:** ${report.project}`,
      `- **Dialect:** ${DIALECT_LABELS[report.dialect] || report.dialect}`,
      `- **Analyzed At:** ${formatDateTime(report.timestamp)}`,
      `- **Heuristic Risk Score:** ${report.score} / 100 (${SEVERITY_LABELS[report.classification]})`,
      `- **Migration Verdict:** ${report.verdict}`,
      `- **Overall Rollback Posture:** ${report.rollbackSummary.overallStatus}`,
      '',
      '> *Note: Risk scores and findings are produced by static heuristic analysis and do not guarantee production safety. Validate against table volume, live traffic, and staging replicas.*',
      '',
      '## Risk Summary',
      '',
      `| Severity | Count |`,
      `| --- | ---: |`,
      `| Critical | ${report.counts.critical} |`,
      `| High | ${report.counts.high} |`,
      `| Medium | ${report.counts.medium} |`,
      `| Low | ${report.counts.low} |`,
      '',
      '## Detailed Findings',
      '',
    ];

    if (report.findings.length === 0) {
      lines.push('No static risk patterns were detected in this migration script.');
      lines.push('');
    } else {
      for (const f of report.findings) {
        lines.push(`### [${SEVERITY_LABELS[f.severity]}] ${f.ruleName}${f.manualReview ? ' (Manual Review Required)' : ''}`);
        lines.push(`- **Line:** ${f.line || 1}`);
        lines.push(`- **Rollback Assessment:** ${f.rollbackStatus} — ${f.rollbackNote}`);
        lines.push('');
        lines.push('```sql');
        lines.push(f.statement);
        lines.push('```');
        lines.push('');
        lines.push(`- **Explanation:** ${f.explanation}`);
        lines.push(`- **Potential Impact:** ${f.impact}`);
        lines.push(`- **Recommended Fix:** ${f.recommendedFix}`);
        lines.push('');
      }
    }

    lines.push('## Recommendations');
    lines.push('');
    for (const r of report.recommendations) {
      lines.push(`- **[${r.priority}] ${r.title}:** ${r.description}`);
    }
    lines.push('');
    lines.push('## Rollback Assessment');
    lines.push('');
    lines.push(`**Status:** ${report.rollbackSummary.overallStatus}`);
    lines.push('');
    lines.push(report.rollbackSummary.overallNote);
    lines.push('');
    lines.push('```sql');
    lines.push(report.rollbackSummary.draftSql);
    lines.push('```');
    lines.push('');

    return lines.join('\n');
  },

  downloadFile(content, filename, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 500);
  },

  async copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        // Fallback below
      }
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  },
};

/* ============================================================================
   7. Formatting Helpers & Toast / Confirmation Utilities
   ============================================================================ */

function formatDateTime(iso) {
  try {
    const d = new Date(iso);
    return d.toLocaleString(undefined, {
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

function formatRelativeTime(iso) {
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

function formatFileDate(d) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
}

function sanitizeFilename(name) {
  return name.replace(/[^A-Za-z0-9._-]/g, '_').replace(/\.sql$/i, '');
}

function showToast(message) {
  const stack = document.getElementById('toast-stack');
  if (!stack) return;
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(4px)';
    setTimeout(() => el.remove(), 180);
  }, 2600);
}

let pendingConfirmResolve = null;

function openConfirmModal(title, message, confirmLabel = 'Confirm') {
  return new Promise((resolve) => {
    const modal = document.getElementById('confirm-modal');
    document.getElementById('confirm-modal-title').textContent = title;
    document.getElementById('confirm-modal-message').textContent = message;
    document.getElementById('confirm-ok-btn').textContent = confirmLabel;
    modal.hidden = false;
    pendingConfirmResolve = resolve;
    document.getElementById('confirm-ok-btn').focus();
  });
}

function closeConfirmModal(result) {
  const modal = document.getElementById('confirm-modal');
  modal.hidden = true;
  if (pendingConfirmResolve) {
    const fn = pendingConfirmResolve;
    pendingConfirmResolve = null;
    fn(result);
  }
}

/* ============================================================================
   8. Application State & UI Controllers
   ============================================================================ */

const state = {
  prefs: Storage.loadPrefs(),
  history: Storage.loadHistory(),
  activity: Storage.loadActivity(),
  activeView: 'overview',
  overviewScope: 'all',
  currentReport: null,
  selectedReportId: null,
  historyFilter: {
    search: '',
    severity: 'all',
    sort: 'newest',
  },
};

function logActivity(action, detail, project) {
  state.activity.unshift({
    id: `ACT-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
    action,
    detail,
    project: project || state.prefs.activeProject,
    timestamp: new Date().toISOString(),
  });
  Storage.saveActivity(state.activity);
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  const settingTheme = document.getElementById('setting-theme');
  if (settingTheme) settingTheme.value = theme;
}

function setTopbarStatus(text) {
  const el = document.getElementById('topbar-status-value');
  if (el) el.textContent = text;
}

function renderProjectControls() {
  const selector = document.getElementById('project-selector');
  selector.innerHTML = state.prefs.projects
    .map(
      (proj) =>
        `<option value="${escapeHtml(proj)}"${proj === state.prefs.activeProject ? ' selected' : ''}>${escapeHtml(proj)}</option>`
    )
    .join('');

  const list = document.getElementById('settings-project-list');
  if (list) {
    list.innerHTML = state.prefs.projects
      .map(
        (proj) => `
          <li class="project-list-item">
            <span class="mono">${escapeHtml(proj)}${proj === state.prefs.activeProject ? ' · Active' : ''}</span>
            <div class="row-actions">
              ${
                proj !== state.prefs.activeProject
                  ? `<button type="button" class="btn btn-ghost btn-sm" data-select-project="${escapeHtml(proj)}">Select</button>`
                  : ''
              }
              ${
                state.prefs.projects.length > 1
                  ? `<button type="button" class="btn btn-ghost btn-sm text-critical" data-remove-project="${escapeHtml(proj)}">Remove</button>`
                  : ''
              }
            </div>
          </li>
        `
      )
      .join('');
  }
}

function syncSidebarBadges() {
  const countEl = document.getElementById('sidebar-history-count');
  if (countEl) countEl.textContent = String(state.history.length);
  const dialectEl = document.getElementById('sidebar-dialect-label');
  if (dialectEl) dialectEl.textContent = DIALECT_LABELS[state.prefs.dialect] || state.prefs.dialect;
}

function navigateTo(view) {
  state.activeView = view;
  document.querySelectorAll('.view-section').forEach((sec) => {
    sec.classList.toggle('active', sec.id === `view-${view}`);
  });
  document.querySelectorAll('.nav-item[data-view]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === view);
  });

  // Close mobile sidebar if open
  closeMobileSidebar();

  if (view === 'overview') renderOverview();
  if (view === 'history') renderHistoryView();
  if (view === 'reports') renderReportsView();
  if (view === 'settings') renderSettingsView();
}

function closeMobileSidebar() {
  const sidebar = document.getElementById('sidebar');
  const backdrop = document.getElementById('sidebar-backdrop');
  const menuBtn = document.getElementById('mobile-menu-btn');
  sidebar.classList.remove('open');
  backdrop.hidden = true;
  menuBtn.setAttribute('aria-expanded', 'false');
}

/* ============================================================================
   9. Dual SQL Editor Controller
   ============================================================================ */

function updateEditorVisuals(side) {
  const textarea = document.getElementById(`${side}-sql-input`);
  const highlight = document.getElementById(`${side}-highlight`);
  const gutter = document.getElementById(`${side}-gutter`);
  const stats = document.getElementById(`${side}-stats`);

  const value = textarea.value;
  highlight.innerHTML = SqlParser.highlightSql(value);

  const lineCount = Math.max(1, value.split('\n').length);
  let nums = '';
  for (let i = 1; i <= lineCount; i += 1) {
    nums += i === lineCount ? `${i}` : `${i}\n`;
  }
  gutter.textContent = nums;

  const stmtCount = SqlParser.splitStatements(value).length;
  stats.textContent = `${value.trim() ? lineCount : 0} lines · ${stmtCount} statement${stmtCount === 1 ? '' : 's'}`;
}

function bindEditor(side) {
  const textarea = document.getElementById(`${side}-sql-input`);
  const highlight = document.getElementById(`${side}-highlight`);
  const gutter = document.getElementById(`${side}-gutter`);

  const syncScroll = () => {
    highlight.scrollTop = textarea.scrollTop;
    highlight.scrollLeft = textarea.scrollLeft;
    gutter.scrollTop = textarea.scrollTop;
  };

  textarea.addEventListener('input', () => {
    updateEditorVisuals(side);
    syncScroll();
  });

  textarea.addEventListener('scroll', syncScroll);

  textarea.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      textarea.value = `${textarea.value.slice(0, start)}  ${textarea.value.slice(end)}`;
      textarea.selectionStart = textarea.selectionEnd = start + 2;
      updateEditorVisuals(side);
    } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      runMigrationAnalysis();
    }
  });

  // File upload (.sql)
  const fileInput = document.getElementById(`upload-${side}-sql`);
  fileInput.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      textarea.value = String(reader.result || '');
      updateEditorVisuals(side);
      if (side === 'new' && !document.getElementById('migration-name-input').value.trim()) {
        document.getElementById('migration-name-input').value = file.name;
      }
      showToast(`Loaded ${file.name}`);
      fileInput.value = '';
    };
    reader.readAsText(file);
  });

  // Clear button
  document.getElementById(`clear-${side}-btn`).addEventListener('click', () => {
    textarea.value = '';
    updateEditorVisuals(side);
  });
}

function loadSample(sampleKey, autoRun = false) {
  const sample = SAMPLES[sampleKey];
  if (!sample) return;

  document.getElementById('migration-name-input').value = sample.name;
  document.getElementById('dialect-selector').value = sample.dialect;
  document.getElementById('prev-sql-input').value = sample.prevSql;
  document.getElementById('new-sql-input').value = sample.newSql;
  updateEditorVisuals('prev');
  updateEditorVisuals('new');
  hideAnalyzerError();

  if (autoRun) {
    navigateTo('analyzer');
    runMigrationAnalysis();
  } else {
    showToast(`Loaded sample: ${sample.name}`);
  }
}

function showAnalyzerError(msg) {
  const banner = document.getElementById('analyzer-error-banner');
  banner.textContent = msg;
  banner.hidden = false;
}

function hideAnalyzerError() {
  const banner = document.getElementById('analyzer-error-banner');
  banner.hidden = true;
  banner.textContent = '';
}

function runMigrationAnalysis() {
  const prevSql = document.getElementById('prev-sql-input').value;
  const newSql = document.getElementById('new-sql-input').value;
  const dialect = document.getElementById('dialect-selector').value;
  const rawName = document.getElementById('migration-name-input').value.trim();

  if (!newSql.trim()) {
    showAnalyzerError('Paste or upload a target SQL migration script in the "New Schema / Migration" panel before running analysis.');
    return;
  }

  const parsedNew = SqlParser.splitStatements(newSql);
  if (parsedNew.length === 0) {
    showAnalyzerError('The target SQL contains only comments or whitespace. Add at least one executable SQL statement to analyze.');
    return;
  }

  hideAnalyzerError();

  const report = RiskEngine.analyze({
    prevSql,
    newSql,
    dialect,
    strictMode: state.prefs.strictMode,
    migrationName: rawName || `migration_${formatFileDate(new Date())}.sql`,
    project: state.prefs.activeProject,
  });

  state.currentReport = report;
  state.selectedReportId = report.id;

  if (state.prefs.autoSave) {
    state.history.unshift(report);
    Storage.saveHistory(state.history);
  }

  logActivity(
    `Analyzed ${report.name}`,
    `Score ${report.score}/100 · ${SEVERITY_LABELS[report.classification]} · ${report.findings.length} finding${report.findings.length === 1 ? '' : 's'}`,
    report.project
  );

  setTopbarStatus(`Last: ${SEVERITY_LABELS[report.classification]} (${report.score}/100)`);
  syncSidebarBadges();

  const mount = document.getElementById('analyzer-results-mount');
  mount.hidden = false;
  renderReportInto(mount, report, 'analyzer');
  mount.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/* ============================================================================
   10. Shared Report Renderer (Analyzer Results & Reports View)
   ============================================================================ */

function getRollbackTagClass(status) {
  if (status === ROLLBACK_STATUS.MANUAL) return 'manual';
  if (status === ROLLBACK_STATUS.INCOMPLETE) return 'incomplete';
  return 'available';
}

function renderReportInto(container, report, instanceKey) {
  const radius = 34;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - report.score / 100);

  container.innerHTML = `
    <div class="report-header-card">
      <div class="report-top-row">
        <div class="report-score-block">
          <div class="score-ring-wrap" aria-label="Heuristic risk score ${report.score} out of 100">
            <svg class="score-ring-svg" viewBox="0 0 82 82">
              <circle class="score-ring-track" cx="41" cy="41" r="${radius}" />
              <circle
                class="score-ring-value ${report.classification}"
                cx="41"
                cy="41"
                r="${radius}"
                stroke-dasharray="${circumference.toFixed(2)}"
                stroke-dashoffset="${dashOffset.toFixed(2)}"
              />
            </svg>
            <div class="score-ring-center">
              <span class="score-number tabular-nums">${report.score}</span>
              <span class="score-max">/ 100</span>
            </div>
          </div>

          <div class="report-verdict-group">
            <div class="report-meta-line">
              <span class="sev-label ${report.classification}">
                <span class="sev-marker" aria-hidden="true"></span>
                ${SEVERITY_LABELS[report.classification]} Risk
              </span>
              <span aria-hidden="true">·</span>
              <span class="mono">${escapeHtml(report.name)}</span>
              <span aria-hidden="true">·</span>
              <span>${escapeHtml(report.project)}</span>
              <span aria-hidden="true">·</span>
              <span>${escapeHtml(DIALECT_LABELS[report.dialect] || report.dialect)}</span>
              <span aria-hidden="true">·</span>
              <span class="tabular-nums">${escapeHtml(formatDateTime(report.timestamp))}</span>
            </div>
            <h2 class="report-verdict-title">${escapeHtml(report.verdict)}</h2>
            <p class="report-disclaimer">
              Heuristic static analysis score (${report.statementCount} statement${report.statementCount === 1 ? '' : 's'} inspected).
              Static checks do not guarantee production safety—verify against live table volume, lock timeouts, and staging replicas.
            </p>
          </div>
        </div>

        <div class="report-export-actions">
          <button type="button" class="btn btn-secondary btn-sm" data-export="md">Download Markdown</button>
          <button type="button" class="btn btn-secondary btn-sm" data-export="json">Download JSON</button>
          <button type="button" class="btn btn-secondary btn-sm" data-export="copy">Copy Report</button>
        </div>
      </div>

      <div class="risk-summary-strip">
        <div class="summary-metric">
          <span class="summary-metric-label">Critical Findings</span>
          <span class="summary-metric-val tabular-nums text-critical">${report.counts.critical}</span>
        </div>
        <div class="summary-metric">
          <span class="summary-metric-label">High Findings</span>
          <span class="summary-metric-val tabular-nums text-high">${report.counts.high}</span>
        </div>
        <div class="summary-metric">
          <span class="summary-metric-label">Medium Findings</span>
          <span class="summary-metric-val tabular-nums text-medium">${report.counts.medium}</span>
        </div>
        <div class="summary-metric">
          <span class="summary-metric-label">Low Findings</span>
          <span class="summary-metric-val tabular-nums text-low">${report.counts.low}</span>
        </div>
        <div class="summary-metric">
          <span class="summary-metric-label">Rollback Assessment</span>
          <span class="rollback-status-tag ${getRollbackTagClass(report.rollbackSummary.overallStatus)}">
            ${escapeHtml(report.rollbackSummary.overallStatus)}
          </span>
        </div>
      </div>
    </div>

    <div class="report-tabs-bar">
      <div class="report-tabs" role="tablist" aria-label="Report sections">
        <button type="button" class="report-tab active" role="tab" aria-selected="true" data-rtab="findings">
          Detailed Findings (${report.findings.length})
        </button>
        <button type="button" class="report-tab" role="tab" aria-selected="false" data-rtab="recommendations">
          Recommendations (${report.recommendations.length})
        </button>
        <button type="button" class="report-tab" role="tab" aria-selected="false" data-rtab="rollback">
          Rollback Analysis
        </button>
        <button type="button" class="report-tab" role="tab" aria-selected="false" data-rtab="diff">
          Migration Diff (${report.diff.length})
        </button>
      </div>
    </div>

    <!-- Tab 1: Findings -->
    <div class="report-tab-panel active" data-rpanel="findings">
      <div class="findings-toolbar">
        <div class="segmented-control" data-finding-filter role="group" aria-label="Filter findings by severity">
          <button type="button" class="seg-btn active" data-sev="all">All (${report.findings.length})</button>
          <button type="button" class="seg-btn" data-sev="critical">Critical (${report.counts.critical})</button>
          <button type="button" class="seg-btn" data-sev="high">High (${report.counts.high})</button>
          <button type="button" class="seg-btn" data-sev="medium">Medium (${report.counts.medium})</button>
          <button type="button" class="seg-btn" data-sev="low">Low (${report.counts.low})</button>
        </div>
        <span class="panel-subtitle">Ordered by severity and SQL line position</span>
      </div>
      <div class="findings-list-mount" data-findings-mount></div>
    </div>

    <!-- Tab 2: Recommendations -->
    <div class="report-tab-panel" data-rpanel="recommendations">
      <div class="panel">
        <div class="panel-header">
          <div>
            <h3 class="section-title">Actionable Recommendations</h3>
            <p class="panel-subtitle">Generated specifically from the SQL operations detected in this migration</p>
          </div>
        </div>
        <ul class="rec-list">
          ${report.recommendations
            .map(
              (r) => `
              <li class="rec-item">
                <div>
                  <div class="rec-title">${escapeHtml(r.title)}</div>
                  <p class="rec-desc">${escapeHtml(r.description)}</p>
                </div>
                <span class="rec-priority text-${r.priority.toLowerCase()}">${escapeHtml(r.priority)}</span>
              </li>
            `
            )
            .join('')}
        </ul>
      </div>
    </div>

    <!-- Tab 3: Rollback Analysis -->
    <div class="report-tab-panel" data-rpanel="rollback">
      <div class="panel">
        <div class="panel-header">
          <div>
            <h3 class="section-title">Rollback Posture: <span class="rollback-status-tag ${getRollbackTagClass(report.rollbackSummary.overallStatus)}">${escapeHtml(report.rollbackSummary.overallStatus)}</span></h3>
            <p class="panel-subtitle">${escapeHtml(report.rollbackSummary.overallNote)}</p>
          </div>
          <button type="button" class="btn btn-secondary btn-sm" data-copy-rollback>Copy Draft SQL</button>
        </div>
        <div class="panel-body">
          <div class="risk-summary-strip" style="border-top:none; padding-top:0; margin-bottom:18px; grid-template-columns: repeat(3, minmax(0, 1fr));">
            <div class="summary-metric">
              <span class="summary-metric-label">Rollback available</span>
              <span class="summary-metric-val tabular-nums text-low">${report.rollbackSummary.available}</span>
            </div>
            <div class="summary-metric">
              <span class="summary-metric-label">Rollback incomplete</span>
              <span class="summary-metric-val tabular-nums text-high">${report.rollbackSummary.incomplete}</span>
            </div>
            <div class="summary-metric">
              <span class="summary-metric-label">Manual recovery required</span>
              <span class="summary-metric-val tabular-nums text-critical">${report.rollbackSummary.manual}</span>
            </div>
          </div>

          <div class="finding-field-label">Synthesized Rollback Reference SQL (Review Required)</div>
          <pre class="sql-snippet">${SqlParser.highlightSql(report.rollbackSummary.draftSql)}</pre>
        </div>
      </div>
    </div>

    <!-- Tab 4: Migration Diff Viewer -->
    <div class="report-tab-panel" data-rpanel="diff">
      <div class="diff-toolbar">
        <div class="segmented-control" data-diff-filter role="group" aria-label="Filter diff entries">
          <button type="button" class="seg-btn active" data-df="all">All Statements</button>
          <button type="button" class="seg-btn" data-df="changes">Changes Only</button>
          <button type="button" class="seg-btn" data-df="destructive">Destructive Only</button>
        </div>
        <div class="diff-legend">
          <span class="diff-legend-item"><span class="diff-swatch add"></span>Added</span>
          <span class="diff-legend-item"><span class="diff-swatch rem"></span>Removed</span>
          <span class="diff-legend-item"><span class="diff-swatch mod"></span>Modified</span>
        </div>
      </div>
      <div class="diff-container" data-diff-mount></div>
    </div>
  `;

  // Render initial findings list & diff list
  const renderFindingsList = (sevFilter) => {
    const mount = container.querySelector('[data-findings-mount]');
    const filtered = sevFilter === 'all'
      ? report.findings
      : report.findings.filter((f) => f.severity === sevFilter);

    if (filtered.length === 0) {
      mount.innerHTML = `
        <div class="panel">
          <div class="table-empty">
            ${
              report.findings.length === 0
                ? 'No risky patterns were detected by static SQL rules. Always verify runtime performance on staging.'
                : `No ${sevFilter} findings in this migration.`
            }
          </div>
        </div>
      `;
      return;
    }

    mount.innerHTML = filtered
      .map(
        (f) => `
        <article class="finding-card">
          <div class="finding-header">
            <div class="finding-title-row">
              <span class="sev-label ${f.severity}">
                <span class="sev-marker" aria-hidden="true"></span>
                ${SEVERITY_LABELS[f.severity]}
              </span>
              <span class="finding-rule">${escapeHtml(f.ruleName)}</span>
            </div>
            <div class="finding-meta-right">
              ${f.manualReview ? '<span class="manual-review-note">Manual review required</span><span aria-hidden="true">·</span>' : ''}
              <span class="mono">Line ${f.line || 1}</span>
              <span aria-hidden="true">·</span>
              <span class="mono">${escapeHtml(f.id)}</span>
            </div>
          </div>

          <div class="finding-body">
            <pre class="sql-snippet">${SqlParser.highlightSql(f.statement)}</pre>

            <div class="finding-details-grid">
              <div>
                <div class="finding-field-label">Explanation</div>
                <p class="finding-field-text">${escapeHtml(f.explanation)}</p>
              </div>
              <div>
                <div class="finding-field-label">Potential Impact</div>
                <p class="finding-field-text">${escapeHtml(f.impact)}</p>
              </div>
            </div>

            <div>
              <div class="finding-field-label">Recommended Fix</div>
              <p class="finding-field-text">${escapeHtml(f.recommendedFix)}</p>
            </div>

            <div class="finding-rollback-row">
              <div class="rollback-status-line">
                <span class="finding-field-label" style="margin:0;">Rollback Assessment:</span>
                <span class="rollback-status-tag ${getRollbackTagClass(f.rollbackStatus)}">${escapeHtml(f.rollbackStatus)}</span>
              </div>
              <p class="muted-text" style="font-size:12.5px;">${escapeHtml(f.rollbackNote)}</p>
            </div>
          </div>
        </article>
      `
      )
      .join('');
  };

  const renderDiffList = (mode) => {
    const mount = container.querySelector('[data-diff-mount]');
    let items = report.diff;
    if (mode === 'changes') {
      items = items.filter((d) => d.type !== 'unchanged');
    } else if (mode === 'destructive') {
      items = items.filter((d) => d.destructive);
    }

    if (items.length === 0) {
      mount.innerHTML = `<div class="table-empty">No statements match the selected diff filter.</div>`;
      return;
    }

    mount.innerHTML = items
      .map((entry) => {
        const tagLabel =
          entry.type === 'added'
            ? '+ Added'
            : entry.type === 'removed'
              ? '- Removed'
              : entry.type === 'modified'
                ? '~ Modified'
                : 'Unchanged';

        let bodyHtml = '';
        if (entry.type === 'modified') {
          bodyHtml = `
            <pre class="diff-code modified-old">- ${SqlParser.highlightSql(entry.oldRaw)}</pre>
            <pre class="diff-code ${entry.destructive ? 'destructive' : 'modified-new'}">+ ${SqlParser.highlightSql(entry.newRaw)}</pre>
          `;
        } else if (entry.type === 'removed') {
          bodyHtml = `<pre class="diff-code ${entry.destructive ? 'destructive' : 'removed'}">- ${SqlParser.highlightSql(entry.oldRaw)}</pre>`;
        } else if (entry.type === 'added') {
          bodyHtml = `<pre class="diff-code ${entry.destructive ? 'destructive' : 'added'}">+ ${SqlParser.highlightSql(entry.newRaw)}</pre>`;
        } else {
          bodyHtml = `<pre class="diff-code">${SqlParser.highlightSql(entry.newRaw)}</pre>`;
        }

        return `
          <div class="diff-entry">
            <div class="diff-entry-head">
              <span><span class="diff-tag ${entry.type}">${tagLabel}</span> · ${escapeHtml(entry.label)}</span>
              ${entry.destructive ? '<span class="diff-destructive-flag">Potentially destructive</span>' : ''}
            </div>
            ${bodyHtml}
          </div>
        `;
      })
      .join('');
  };

  renderFindingsList('all');
  renderDiffList('all');

  // Wire sub-tabs
  container.querySelectorAll('.report-tab').forEach((tabBtn) => {
    tabBtn.addEventListener('click', () => {
      const target = tabBtn.dataset.rtab;
      container.querySelectorAll('.report-tab').forEach((b) => {
        const active = b.dataset.rtab === target;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      });
      container.querySelectorAll('.report-tab-panel').forEach((panel) => {
        panel.classList.toggle('active', panel.dataset.rpanel === target);
      });
    });
  });

  // Wire finding severity filter
  container.querySelectorAll('[data-finding-filter] .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      container.querySelectorAll('[data-finding-filter] .seg-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      renderFindingsList(btn.dataset.sev);
    });
  });

  // Wire diff filter
  container.querySelectorAll('[data-diff-filter] .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      container.querySelectorAll('[data-diff-filter] .seg-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      renderDiffList(btn.dataset.df);
    });
  });

  // Wire export actions
  container.querySelector('[data-export="md"]').addEventListener('click', () => {
    const md = Exporter.toMarkdown(report);
    Exporter.downloadFile(md, `${sanitizeFilename(report.name)}_report.md`, 'text/markdown;charset=utf-8');
    showToast('Downloaded Markdown report');
  });

  container.querySelector('[data-export="json"]').addEventListener('click', () => {
    const json = JSON.stringify(report, null, 2);
    Exporter.downloadFile(json, `${sanitizeFilename(report.name)}_report.json`, 'application/json;charset=utf-8');
    showToast('Downloaded JSON report');
  });

  container.querySelector('[data-export="copy"]').addEventListener('click', async () => {
    const ok = await Exporter.copyText(Exporter.toMarkdown(report));
    showToast(ok ? 'Report copied to clipboard' : 'Unable to copy to clipboard');
  });

  const copyRollbackBtn = container.querySelector('[data-copy-rollback]');
  if (copyRollbackBtn) {
    copyRollbackBtn.addEventListener('click', async () => {
      const ok = await Exporter.copyText(report.rollbackSummary.draftSql);
      showToast(ok ? 'Draft rollback SQL copied' : 'Unable to copy rollback SQL');
    });
  }

  // Keep reference clean
  container.dataset.renderedInstance = instanceKey;
}

/* ============================================================================
   11. Overview Dashboard Renderer (Real Data Only)
   ============================================================================ */

function renderOverview() {
  const scopedHistory = state.overviewScope === 'project'
    ? state.history.filter((r) => r.project === state.prefs.activeProject)
    : state.history;

  const scopedActivity = state.overviewScope === 'project'
    ? state.activity.filter((a) => a.project === state.prefs.activeProject)
    : state.activity;

  const totalAnalyzed = scopedHistory.length;
  const totalCriticalFindings = scopedHistory.reduce((acc, r) => acc + (r.counts?.critical || 0), 0);
  const highRiskMigrations = scopedHistory.filter(
    (r) => r.classification === 'high' || r.classification === 'critical'
  ).length;
  const safeMigrations = scopedHistory.filter((r) => r.classification === 'low').length;

  document.getElementById('kpi-total-analyzed').textContent = String(totalAnalyzed);
  document.getElementById('kpi-total-caption').textContent = totalAnalyzed === 0
    ? 'No sessions recorded yet'
    : state.overviewScope === 'project'
      ? `In project ${state.prefs.activeProject}`
      : `Across ${new Set(scopedHistory.map((r) => r.project)).size} project${new Set(scopedHistory.map((r) => r.project)).size === 1 ? '' : 's'}`;

  document.getElementById('kpi-critical-risks').textContent = String(totalCriticalFindings);
  document.getElementById('kpi-high-risk-migrations').textContent = String(highRiskMigrations);
  document.getElementById('kpi-safe-migrations').textContent = String(safeMigrations);

  // Show onboarding panel only when total history across all projects is empty
  const emptyBanner = document.getElementById('overview-empty-state');
  emptyBanner.hidden = state.history.length > 0;

  // Risk Distribution Chart
  const chartMount = document.getElementById('overview-risk-chart');
  const dist = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const r of scopedHistory) {
    dist.critical += r.counts?.critical || 0;
    dist.high += r.counts?.high || 0;
    dist.medium += r.counts?.medium || 0;
    dist.low += r.counts?.low || 0;
  }
  const totalFindings = dist.critical + dist.high + dist.medium + dist.low;

  if (totalAnalyzed === 0) {
    chartMount.innerHTML = `<div class="table-empty" style="padding:28px 12px;">Analyze a migration to populate the risk distribution chart.</div>`;
  } else {
    const pct = (n) => (totalFindings > 0 ? Math.round((n / totalFindings) * 100) : 0);
    const barW = (n) => (totalFindings > 0 ? (n / totalFindings) * 100 : 0);

    chartMount.innerHTML = `
      <div class="chart-stack-bar" role="img" aria-label="Risk findings distribution bar">
        ${dist.critical > 0 ? `<div class="chart-stack-seg" style="width:${barW(dist.critical)}%; background:var(--critical);" title="Critical: ${dist.critical}"></div>` : ''}
        ${dist.high > 0 ? `<div class="chart-stack-seg" style="width:${barW(dist.high)}%; background:var(--high);" title="High: ${dist.high}"></div>` : ''}
        ${dist.medium > 0 ? `<div class="chart-stack-seg" style="width:${barW(dist.medium)}%; background:var(--medium);" title="Medium: ${dist.medium}"></div>` : ''}
        ${dist.low > 0 ? `<div class="chart-stack-seg" style="width:${barW(dist.low)}%; background:var(--low);" title="Low: ${dist.low}"></div>` : ''}
      </div>
      <div class="chart-rows">
        ${['critical', 'high', 'medium', 'low']
          .map(
            (sev) => `
            <div class="chart-row">
              <span class="chart-row-label text-${sev}">${SEVERITY_LABELS[sev]}</span>
              <div class="chart-track">
                <div class="chart-fill ${sev}" style="width:${barW(dist[sev])}%;"></div>
              </div>
              <span class="chart-row-val tabular-nums">${dist[sev]} (${pct(dist[sev])}%)</span>
            </div>
          `
          )
          .join('')}
      </div>
      <div class="chart-footnote">
        <span>Total findings inspected</span>
        <span class="mono tabular-nums">${totalFindings} across ${totalAnalyzed} run${totalAnalyzed === 1 ? '' : 's'}</span>
      </div>
    `;
  }

  // Recent Migration Activity Feed
  const activityMount = document.getElementById('overview-activity-feed');
  if (scopedActivity.length === 0) {
    activityMount.innerHTML = `<div class="table-empty" style="padding:28px 12px;">No activity recorded yet. Analysis runs and exports appear here.</div>`;
  } else {
    activityMount.innerHTML = `
      <ul class="activity-list">
        ${scopedActivity
          .slice(0, 6)
          .map(
            (a) => `
            <li class="activity-item">
              <div class="activity-main">
                <div>${escapeHtml(a.action)}</div>
                <div class="activity-meta">${escapeHtml(a.detail)} · ${escapeHtml(a.project)}</div>
              </div>
              <span class="activity-time tabular-nums">${escapeHtml(formatRelativeTime(a.timestamp))}</span>
            </li>
          `
          )
          .join('')}
      </ul>
    `;
  }

  // Recent Analysis History Table
  const tableMount = document.getElementById('overview-recent-table');
  if (scopedHistory.length === 0) {
    tableMount.innerHTML = `<div class="table-empty">No completed analyses yet. Click "Analyze Migration" to run your first check.</div>`;
  } else {
    tableMount.innerHTML = `
      <table class="data-table">
        <thead>
          <tr>
            <th>Migration</th>
            <th>Date &amp; Time</th>
            <th>Classification</th>
            <th class="col-num">Risk Score</th>
            <th class="col-num">Findings</th>
            <th class="col-actions">Actions</th>
          </tr>
        </thead>
        <tbody>
          ${scopedHistory
            .slice(0, 5)
            .map(
              (r) => `
              <tr>
                <td>
                  <button type="button" class="table-link mono" data-open-report="${escapeHtml(r.id)}">${escapeHtml(r.name)}</button>
                  <span class="table-sub">${escapeHtml(r.project)} · ${escapeHtml(DIALECT_LABELS[r.dialect] || r.dialect)}</span>
                </td>
                <td class="mono tabular-nums" style="font-size:12px; color:var(--text-secondary);">${escapeHtml(formatDateTime(r.timestamp))}</td>
                <td>
                  <span class="sev-label ${r.classification}">
                    <span class="sev-marker" aria-hidden="true"></span>
                    ${SEVERITY_LABELS[r.classification]}
                  </span>
                </td>
                <td class="col-num tabular-nums">${r.score} / 100</td>
                <td class="col-num tabular-nums">${r.findings.length}</td>
                <td class="col-actions">
                  <button type="button" class="btn btn-ghost btn-sm" data-open-report="${escapeHtml(r.id)}">Open Report</button>
                </td>
              </tr>
            `
            )
            .join('')}
        </tbody>
      </table>
    `;
  }
}

/* ============================================================================
   12. Migration History View
   ============================================================================ */

function renderHistoryView() {
  const container = document.getElementById('history-table-container');
  const { search, severity, sort } = state.historyFilter;
  const q = search.trim().toLowerCase();

  let rows = [...state.history];
  if (q) {
    rows = rows.filter(
      (r) => r.name.toLowerCase().includes(q) || r.project.toLowerCase().includes(q)
    );
  }
  if (severity !== 'all') {
    rows = rows.filter((r) => r.classification === severity);
  }

  if (sort === 'highest-risk') {
    rows.sort((a, b) => b.score - a.score);
  } else if (sort === 'most-findings') {
    rows.sort((a, b) => b.findings.length - a.findings.length);
  } else {
    rows.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  }

  if (rows.length === 0) {
    container.innerHTML = `
      <div class="table-empty">
        ${
          state.history.length === 0
            ? 'Your migration history is empty. Run an analysis to save reports locally.'
            : 'No saved analyses match your current search or severity filter.'
        }
      </div>
    `;
    return;
  }

  container.innerHTML = `
    <table class="data-table">
      <thead>
        <tr>
          <th>Migration Name</th>
          <th>Date &amp; Time</th>
          <th>Risk Classification</th>
          <th>Rollback Posture</th>
          <th class="col-num">Risk Score</th>
          <th class="col-num">Findings</th>
          <th class="col-actions">Actions</th>
        </tr>
      </thead>
      <tbody>
        ${rows
          .map(
            (r) => `
            <tr>
              <td>
                <button type="button" class="table-link mono" data-open-report="${escapeHtml(r.id)}">${escapeHtml(r.name)}</button>
                <span class="table-sub">${escapeHtml(r.project)} · ${escapeHtml(DIALECT_LABELS[r.dialect] || r.dialect)}</span>
              </td>
              <td class="mono tabular-nums" style="font-size:12px; color:var(--text-secondary);">${escapeHtml(formatDateTime(r.timestamp))}</td>
              <td>
                <span class="sev-label ${r.classification}">
                  <span class="sev-marker" aria-hidden="true"></span>
                  ${SEVERITY_LABELS[r.classification]}
                </span>
              </td>
              <td>
                <span class="rollback-status-tag ${getRollbackTagClass(r.rollbackSummary.overallStatus)}">
                  ${escapeHtml(r.rollbackSummary.overallStatus)}
                </span>
              </td>
              <td class="col-num tabular-nums">${r.score} / 100</td>
              <td class="col-num tabular-nums">${r.findings.length}</td>
              <td class="col-actions">
                <div class="row-actions">
                  <button type="button" class="btn btn-ghost btn-sm" data-open-report="${escapeHtml(r.id)}">Open</button>
                  <button type="button" class="btn btn-ghost btn-sm" data-load-analyzer="${escapeHtml(r.id)}">Edit SQL</button>
                  <button type="button" class="btn btn-ghost btn-sm text-critical" data-delete-report="${escapeHtml(r.id)}">Delete</button>
                </div>
              </td>
            </tr>
          `
          )
          .join('')}
      </tbody>
    </table>
  `;
}

/* ============================================================================
   13. Reports View & Settings View
   ============================================================================ */

function renderReportsView() {
  const selector = document.getElementById('report-selector');
  const headerActions = document.getElementById('reports-header-actions');
  const mount = document.getElementById('reports-mount');

  // Combine saved history with an unsaved currentReport if autoSave was off
  const available = [...state.history];
  if (state.currentReport && !available.some((r) => r.id === state.currentReport.id)) {
    available.unshift(state.currentReport);
  }

  if (available.length === 0) {
    headerActions.hidden = true;
    mount.innerHTML = `
      <div class="panel empty-onboarding">
        <div class="empty-onboarding-body">
          <h2 class="section-title">No reports available yet</h2>
          <p class="muted-text">
            Run a migration analysis to inspect findings, review rollback SQL, compare schema diffs, and export Markdown or JSON reports.
          </p>
          <div class="empty-actions">
            <button type="button" class="btn btn-primary" id="reports-empty-cta">Analyze Migration</button>
          </div>
        </div>
      </div>
    `;
    const cta = document.getElementById('reports-empty-cta');
    if (cta) cta.addEventListener('click', () => navigateTo('analyzer'));
    return;
  }

  headerActions.hidden = false;
  let active = available.find((r) => r.id === state.selectedReportId) || available[0];
  state.selectedReportId = active.id;

  selector.innerHTML = available
    .map(
      (r) =>
        `<option value="${escapeHtml(r.id)}"${r.id === active.id ? ' selected' : ''}>${escapeHtml(r.name)} (${r.score}/100 · ${SEVERITY_LABELS[r.classification]})</option>`
    )
    .join('');

  renderReportInto(mount, active, 'reports');
}

function renderSettingsView() {
  document.getElementById('setting-theme').value = state.prefs.theme;
  document.getElementById('setting-dialect').value = state.prefs.dialect;
  document.getElementById('setting-strict-mode').checked = state.prefs.strictMode;
  document.getElementById('setting-autosave').checked = state.prefs.autoSave;
  renderProjectControls();
}

function openReportById(id) {
  state.selectedReportId = id;
  navigateTo('reports');
}

function loadReportIntoAnalyzer(id) {
  const report = state.history.find((r) => r.id === id);
  if (!report) return;
  document.getElementById('migration-name-input').value = report.name;
  document.getElementById('dialect-selector').value = report.dialect;
  document.getElementById('prev-sql-input').value = report.prevSql || '';
  document.getElementById('new-sql-input').value = report.newSql || '';
  updateEditorVisuals('prev');
  updateEditorVisuals('new');
  hideAnalyzerError();
  navigateTo('analyzer');
  showToast(`Loaded ${report.name} into analyzer`);
}

async function deleteHistoryRecord(id) {
  const target = state.history.find((r) => r.id === id);
  if (!target) return;
  const confirmed = await openConfirmModal(
    'Delete Analysis Record',
    `Remove "${target.name}" from local migration history? This cannot be undone.`,
    'Delete'
  );
  if (!confirmed) return;

  state.history = state.history.filter((r) => r.id !== id);
  Storage.saveHistory(state.history);
  if (state.selectedReportId === id) {
    state.selectedReportId = state.history[0] ? state.history[0].id : null;
  }
  syncSidebarBadges();
  renderHistoryView();
  showToast('Analysis record deleted');
}

async function clearAllHistory() {
  if (state.history.length === 0 && state.activity.length === 0) {
    showToast('History is already empty');
    return;
  }
  const confirmed = await openConfirmModal(
    'Clear All Migration History',
    'Permanently delete all locally saved migration analysis reports and activity logs?',
    'Clear History'
  );
  if (!confirmed) return;

  state.history = [];
  state.activity = [];
  state.currentReport = null;
  state.selectedReportId = null;
  Storage.saveHistory([]);
  Storage.saveActivity([]);
  syncSidebarBadges();
  setTopbarStatus('Ready');

  const inlineResults = document.getElementById('analyzer-results-mount');
  inlineResults.hidden = true;
  inlineResults.innerHTML = '';

  if (state.activeView === 'overview') renderOverview();
  if (state.activeView === 'history') renderHistoryView();
  if (state.activeView === 'reports') renderReportsView();
  showToast('All migration history cleared');
}

/* ============================================================================
   14. Event Binding & Initialization
   ============================================================================ */

function bindGlobalEvents() {
  // Sidebar navigation
  document.querySelectorAll('.nav-item[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => navigateTo(btn.dataset.view));
  });

  document.getElementById('brand-home-link').addEventListener('click', (e) => {
    e.preventDefault();
    navigateTo('overview');
  });

  // Mobile menu
  const menuBtn = document.getElementById('mobile-menu-btn');
  const sidebar = document.getElementById('sidebar');
  const backdrop = document.getElementById('sidebar-backdrop');
  menuBtn.addEventListener('click', () => {
    const isOpen = sidebar.classList.toggle('open');
    backdrop.hidden = !isOpen;
    menuBtn.setAttribute('aria-expanded', String(isOpen));
  });
  backdrop.addEventListener('click', closeMobileSidebar);

  // Project selector in topbar
  document.getElementById('project-selector').addEventListener('change', (e) => {
    state.prefs.activeProject = e.target.value;
    Storage.savePrefs(state.prefs);
    renderProjectControls();
    if (state.activeView === 'overview') renderOverview();
    showToast(`Active project: ${state.prefs.activeProject}`);
  });

  // Theme toggle in topbar
  document.getElementById('theme-toggle-btn').addEventListener('click', () => {
    state.prefs.theme = state.prefs.theme === 'dark' ? 'light' : 'dark';
    Storage.savePrefs(state.prefs);
    applyTheme(state.prefs.theme);
  });

  // Documentation modal
  const docsModal = document.getElementById('docs-modal');
  document.getElementById('open-docs-btn').addEventListener('click', () => {
    docsModal.hidden = false;
  });
  document.getElementById('close-docs-btn').addEventListener('click', () => {
    docsModal.hidden = true;
  });
  docsModal.addEventListener('click', (e) => {
    if (e.target === docsModal) docsModal.hidden = true;
  });

  // Confirmation modal
  const confirmModal = document.getElementById('confirm-modal');
  document.getElementById('confirm-ok-btn').addEventListener('click', () => closeConfirmModal(true));
  document.getElementById('confirm-cancel-btn').addEventListener('click', () => closeConfirmModal(false));
  document.getElementById('confirm-cancel-x').addEventListener('click', () => closeConfirmModal(false));
  confirmModal.addEventListener('click', (e) => {
    if (e.target === confirmModal) closeConfirmModal(false);
  });

  // Escape key closes modals & sample dropdown
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!docsModal.hidden) docsModal.hidden = true;
      if (!confirmModal.hidden) closeConfirmModal(false);
      document.getElementById('sample-dropdown-menu').hidden = true;
      document.getElementById('sample-menu-btn').setAttribute('aria-expanded', 'false');
    }
  });

  // Overview controls
  document.getElementById('overview-analyze-cta').addEventListener('click', () => navigateTo('analyzer'));
  document.getElementById('empty-start-analyzer').addEventListener('click', () => navigateTo('analyzer'));
  document.getElementById('overview-view-all-history').addEventListener('click', () => navigateTo('history'));

  document.querySelectorAll('#view-overview [data-scope]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#view-overview [data-scope]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.overviewScope = btn.dataset.scope;
      renderOverview();
    });
  });

  document.querySelectorAll('[data-quick-sample]').forEach((btn) => {
    btn.addEventListener('click', () => loadSample(btn.dataset.quickSample, true));
  });

  // Analyzer toolbar
  document.getElementById('run-analysis-btn').addEventListener('click', runMigrationAnalysis);

  document.getElementById('dialect-selector').addEventListener('change', (e) => {
    state.prefs.dialect = e.target.value;
    Storage.savePrefs(state.prefs);
    syncSidebarBadges();
  });

  // Sample dropdown
  const sampleBtn = document.getElementById('sample-menu-btn');
  const sampleMenu = document.getElementById('sample-dropdown-menu');
  sampleBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const nextHidden = !sampleMenu.hidden;
    sampleMenu.hidden = nextHidden;
    sampleBtn.setAttribute('aria-expanded', String(!nextHidden));
  });

  sampleMenu.querySelectorAll('[data-sample]').forEach((item) => {
    item.addEventListener('click', () => {
      sampleMenu.hidden = true;
      sampleBtn.setAttribute('aria-expanded', 'false');
      loadSample(item.dataset.sample, false);
    });
  });

  document.addEventListener('click', (e) => {
    if (!document.getElementById('sample-dropdown-wrap').contains(e.target)) {
      sampleMenu.hidden = true;
      sampleBtn.setAttribute('aria-expanded', 'false');
    }
  });

  // Swap inputs
  document.getElementById('swap-inputs-btn').addEventListener('click', () => {
    const prevEl = document.getElementById('prev-sql-input');
    const newEl = document.getElementById('new-sql-input');
    const temp = prevEl.value;
    prevEl.value = newEl.value;
    newEl.value = temp;
    updateEditorVisuals('prev');
    updateEditorVisuals('new');
    showToast('Swapped Previous and New SQL inputs');
  });

  // Reset analyzer
  document.getElementById('reset-analyzer-btn').addEventListener('click', () => {
    document.getElementById('migration-name-input').value = '';
    document.getElementById('prev-sql-input').value = '';
    document.getElementById('new-sql-input').value = '';
    updateEditorVisuals('prev');
    updateEditorVisuals('new');
    hideAnalyzerError();
    const mount = document.getElementById('analyzer-results-mount');
    mount.hidden = true;
    mount.innerHTML = '';
    showToast('Analyzer workspace reset');
  });

  // History controls
  document.getElementById('history-new-analysis-btn').addEventListener('click', () => navigateTo('analyzer'));
  document.getElementById('clear-all-history-btn').addEventListener('click', clearAllHistory);

  document.getElementById('history-search-input').addEventListener('input', (e) => {
    state.historyFilter.search = e.target.value;
    renderHistoryView();
  });

  document.querySelectorAll('#history-severity-filter .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#history-severity-filter .seg-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.historyFilter.severity = btn.dataset.severity;
      renderHistoryView();
    });
  });

  document.getElementById('history-sort-select').addEventListener('change', (e) => {
    state.historyFilter.sort = e.target.value;
    renderHistoryView();
  });

  // Reports selector
  document.getElementById('report-selector').addEventListener('change', (e) => {
    state.selectedReportId = e.target.value;
    renderReportsView();
  });

  // Delegated table clicks (Overview + History + Settings Project List)
  document.getElementById('main-content').addEventListener('click', (e) => {
    const openBtn = e.target.closest('[data-open-report]');
    if (openBtn) {
      openReportById(openBtn.dataset.openReport);
      return;
    }

    const loadBtn = e.target.closest('[data-load-analyzer]');
    if (loadBtn) {
      loadReportIntoAnalyzer(loadBtn.dataset.loadAnalyzer);
      return;
    }

    const delBtn = e.target.closest('[data-delete-report]');
    if (delBtn) {
      deleteHistoryRecord(delBtn.dataset.deleteReport);
      return;
    }

    const selectProjBtn = e.target.closest('[data-select-project]');
    if (selectProjBtn) {
      state.prefs.activeProject = selectProjBtn.dataset.selectProject;
      Storage.savePrefs(state.prefs);
      renderProjectControls();
      showToast(`Switched project to ${state.prefs.activeProject}`);
      return;
    }

    const removeProjBtn = e.target.closest('[data-remove-project]');
    if (removeProjBtn) {
      const target = removeProjBtn.dataset.removeProject;
      state.prefs.projects = state.prefs.projects.filter((p) => p !== target);
      if (state.prefs.activeProject === target) {
        state.prefs.activeProject = state.prefs.projects[0];
      }
      Storage.savePrefs(state.prefs);
      renderProjectControls();
      showToast(`Removed project ${target}`);
    }
  });

  // Settings view bindings
  document.getElementById('setting-theme').addEventListener('change', (e) => {
    state.prefs.theme = e.target.value;
    Storage.savePrefs(state.prefs);
    applyTheme(state.prefs.theme);
  });

  document.getElementById('setting-dialect').addEventListener('change', (e) => {
    state.prefs.dialect = e.target.value;
    Storage.savePrefs(state.prefs);
    document.getElementById('dialect-selector').value = state.prefs.dialect;
    syncSidebarBadges();
  });

  document.getElementById('setting-strict-mode').addEventListener('change', (e) => {
    state.prefs.strictMode = e.target.checked;
    Storage.savePrefs(state.prefs);
    showToast(`Strict Review Mode ${state.prefs.strictMode ? 'enabled' : 'disabled'}`);
  });

  document.getElementById('setting-autosave').addEventListener('change', (e) => {
    state.prefs.autoSave = e.target.checked;
    Storage.savePrefs(state.prefs);
  });

  document.getElementById('add-project-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = document.getElementById('new-project-name');
    const name = input.value.trim();
    if (!name) return;
    if (state.prefs.projects.includes(name)) {
      showToast('Project already exists');
      return;
    }
    state.prefs.projects.push(name);
    state.prefs.activeProject = name;
    Storage.savePrefs(state.prefs);
    input.value = '';
    renderProjectControls();
    showToast(`Added project ${name}`);
  });

  document.getElementById('settings-export-all-btn').addEventListener('click', () => {
    if (state.history.length === 0) {
      showToast('No saved history to export');
      return;
    }
    const payload = {
      exportedAt: new Date().toISOString(),
      tool: 'MigrationGuard',
      count: state.history.length,
      reports: state.history,
    };
    Exporter.downloadFile(
      JSON.stringify(payload, null, 2),
      `migrationguard_history_${formatFileDate(new Date())}.json`,
      'application/json;charset=utf-8'
    );
    showToast('Exported full history JSON');
  });

  document.getElementById('settings-reset-prefs-btn').addEventListener('click', () => {
    state.prefs = { ...DEFAULT_PREFS, projects: [...DEFAULT_PREFS.projects] };
    Storage.savePrefs(state.prefs);
    applyTheme(state.prefs.theme);
    document.getElementById('dialect-selector').value = state.prefs.dialect;
    syncSidebarBadges();
    renderSettingsView();
    showToast('Preferences restored to defaults');
  });

  document.getElementById('settings-clear-history-btn').addEventListener('click', clearAllHistory);
}

function init() {
  applyTheme(state.prefs.theme);
  renderProjectControls();
  syncSidebarBadges();

  document.getElementById('dialect-selector').value = state.prefs.dialect;

  bindEditor('prev');
  bindEditor('new');
  updateEditorVisuals('prev');
  updateEditorVisuals('new');

  bindGlobalEvents();

  if (state.history.length > 0) {
    const latest = state.history[0];
    setTopbarStatus(`Last: ${SEVERITY_LABELS[latest.classification]} (${latest.score}/100)`);
  } else {
    setTopbarStatus('Ready');
  }

  renderOverview();
}

init();
