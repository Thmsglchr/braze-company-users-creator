export interface CsvUserRow {
  rowNumber: number;
  firstName: string;
  lastName: string;
  email: string;
  workspace: string;
  department: string;
  permissionSets: string[];
}

export interface CsvValidationError {
  rowNumber: number;
  message: string;
}

export type ImportStatus = "created" | "updated" | "dry_run" | "failed";

export interface RowImportResult {
  rowNumber: number;
  email: string;
  status: ImportStatus;
  message: string;
}
