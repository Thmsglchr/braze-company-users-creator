import { parse } from "csv-parse/sync";
import { z } from "zod";

import type { CsvUserRow, CsvValidationError } from "./types.js";

const REQUIRED_FIELDS = [
  "first_name",
  "last_name",
  "email",
  "workspace",
  "department",
  "permission_sets",
] as const;

type RequiredField = (typeof REQUIRED_FIELDS)[number];

const FIELD_ALIASES: Record<RequiredField, string[]> = {
  first_name: ["first_name", "first name", "firstname", "first"],
  last_name: ["last_name", "last name", "lastname", "last"],
  email: ["email", "email_address", "email address"],
  workspace: ["workspace", "workspace_name", "app_group_name", "appgroupname", "app group name"],
  department: ["department", "team"],
  permission_sets: [
    "permission_sets",
    "permission set",
    "permission sets",
    "permissions",
    "permission",
    "permission_set",
  ],
};

const USER_ROW_SCHEMA = z.object({
  firstName: z.string().min(1, "first name is required"),
  lastName: z.string().min(1, "last name is required"),
  email: z.string().email("email must be a valid email address"),
  workspace: z.string().min(1, "workspace is required"),
  department: z.string().min(1, "department is required"),
  permissionSets: z
    .array(z.string().min(1))
    .min(1, "permission sets must include at least one value"),
});

const ALIAS_MAP = buildAliasMap();

function normalizeHeader(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function buildAliasMap(): Record<string, RequiredField> {
  const map: Record<string, RequiredField> = {};
  for (const field of REQUIRED_FIELDS) {
    for (const alias of FIELD_ALIASES[field]) {
      map[normalizeHeader(alias)] = field;
    }
  }
  return map;
}

function parsePermissionSets(rawValue: string): string[] {
  const value = rawValue.trim();
  if (!value) {
    return [];
  }

  if (value.startsWith("[") && value.endsWith("]")) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) {
        return parsed
          .map((entry) => String(entry).trim())
          .filter((entry) => entry.length > 0);
      }
    } catch {
      // Fall through to delimited parsing.
    }
  }

  return value
    .split(/[;,|]/g)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export function parseUsersCsv(csvContent: string): {
  rows: CsvUserRow[];
  errors: CsvValidationError[];
} {
  const records = parse(csvContent, {
    columns: true,
    bom: true,
    skip_empty_lines: true,
    trim: true,
  }) as Record<string, string>[];

  if (records.length === 0) {
    return {
      rows: [],
      errors: [{ rowNumber: 1, message: "CSV appears to be empty." }],
    };
  }

  const rows: CsvUserRow[] = [];
  const errors: CsvValidationError[] = [];

  records.forEach((record, index) => {
    const rowNumber = index + 2;
    const mapped: Partial<Record<RequiredField, string>> = {};

    for (const [rawKey, rawValue] of Object.entries(record)) {
      const canonical = ALIAS_MAP[normalizeHeader(rawKey)];
      if (!canonical || mapped[canonical] !== undefined) {
        continue;
      }
      mapped[canonical] = String(rawValue ?? "").trim();
    }

    const validation = USER_ROW_SCHEMA.safeParse({
      firstName: mapped.first_name ?? "",
      lastName: mapped.last_name ?? "",
      email: mapped.email ?? "",
      workspace: mapped.workspace ?? "",
      department: mapped.department ?? "",
      permissionSets: parsePermissionSets(mapped.permission_sets ?? ""),
    });

    if (!validation.success) {
      const message = validation.error.issues
        .map((issue) => issue.message)
        .join("; ");
      errors.push({ rowNumber, message });
      return;
    }

    rows.push({
      rowNumber,
      firstName: validation.data.firstName,
      lastName: validation.data.lastName,
      email: validation.data.email.toLowerCase(),
      workspace: validation.data.workspace,
      department: validation.data.department,
      permissionSets: validation.data.permissionSets,
    });
  });

  return { rows, errors };
}
