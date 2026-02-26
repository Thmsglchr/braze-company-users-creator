import type { CsvUserRow } from "./types.js";

interface BrazeClientConfig {
  baseUrl: string;
  token: string;
  requestOrigin: string;
  permissionAssignmentAttribute?: string;
  appGroupId?: string;
  appGroupName?: string;
}

type PermissionAssignmentAttribute = "permissionSets" | "roles" | "entitlements";

interface ScimPermissionSetAssignment {
  appGroupPermissionSetName?: string;
  appGroupPermissionSetId?: string;
  appGroupPermissionSetID?: string;
  permissions?: string[];
}

interface ScimRoleAssignment extends Record<string, unknown> {
  roleName?: string;
  roleId?: string;
  roleID?: string;
  appGroupName?: string;
  appGroupID?: string;
}

interface ScimAppGroupAssignment {
  appGroupName?: string;
  appGroupId?: string;
  appGroupPermissions?: string[];
  appGroupPermissionSets?: ScimPermissionSetAssignment[];
}

interface ScimPermissions {
  companyPermissions?: string[];
  roles?: ScimRoleAssignment[];
  appGroup?: ScimAppGroupAssignment[];
}

interface ScimUser {
  id: string;
  userName?: string;
  emails?: Array<{ value?: string }>;
  permissions?: ScimPermissions;
}

interface ScimListResponse<T = unknown> {
  Resources?: T[];
  items?: T[];
  results?: T[];
  data?: T[];
  totalResults?: number;
  itemsPerPage?: number;
  startIndex?: number;
}

interface ScimResourceType {
  id?: string;
  name?: string;
  endpoint?: string;
  description?: string;
}

interface SyncUserResult {
  status: "created" | "updated" | "dry_run";
  message: string;
}

export interface BrazeAccessOptions {
  permissionSets: string[];
  endpointSources: string[];
  warnings: string[];
}

const LABEL_KEYS = ["displayName", "display", "name", "value", "id", "title"] as const;

const DEPARTMENT_MAP: Record<string, string> = {
  analytics: "analytics",
  messaging: "messaging",
  settings: "settings",
  audiences: "audiences",
  campaigns: "campaigns",
  canvas: "canvas",
  cards: "cards",
  segments: "segments",
  catalogs: "catalogs",
  contentblocks: "content blocks",
  currents: "currents",
  exports: "exports",
  medialibrary: "media library",
  partnerships: "partnerships",
  preferences: "preferences",
  preferencecenters: "preferences",
  templates: "templates",
  developerconsole: "developer console",
  featureflags: "feature flags",
  marketing: "marketing",
  marketingeditorial: "marketing",
  purchasing: "purchasing",
  retentionmarketing: "retention marketing",
  userservices: "user services",
};

const VALID_DEPARTMENT_CODES = new Set([
  "agency",
  "bi",
  "c_suite",
  "engineering",
  "finance",
  "marketing",
  "pm",
]);

export class BrazeApiError extends Error {
  readonly status: number;
  readonly details: string;

  constructor(status: number, message: string, details: string) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export class BrazeScimClient {
  private readonly baseUrl: URL;
  private readonly token: string;
  private readonly requestOrigin: string;
  private readonly permissionAssignmentAttribute: PermissionAssignmentAttribute;
  private readonly appGroupId?: string;
  private readonly appGroupName?: string;

  constructor(config: BrazeClientConfig) {
    this.baseUrl = new URL(config.baseUrl.endsWith("/") ? config.baseUrl : `${config.baseUrl}/`);
    this.token = config.token;
    this.requestOrigin = config.requestOrigin;
    this.permissionAssignmentAttribute = this.normalizePermissionAssignmentAttribute(
      config.permissionAssignmentAttribute,
    );
    this.appGroupId = this.readOptionalValue(config.appGroupId);
    this.appGroupName = this.readOptionalValue(config.appGroupName);
  }

  async syncUser(user: CsvUserRow, dryRun: boolean): Promise<SyncUserResult> {
    if (dryRun) {
      return {
        status: "dry_run",
        message: "Validated row (dry run).",
      };
    }

    const existing = await this.findUserByEmail(user.email);
    if (existing) {
      await this.updateUser(existing.id, user);
      return {
        status: "updated",
        message: "Updated existing Braze user.",
      };
    }

    try {
      await this.createUser(user);
      return {
        status: "created",
        message: "Created new Braze user.",
      };
    } catch (error) {
      if (error instanceof BrazeApiError && error.status === 409) {
        const existingAfterConflict = await this.findUserByEmail(user.email);
        if (existingAfterConflict) {
          await this.updateUser(existingAfterConflict.id, user);
          return {
            status: "updated",
            message: "Updated existing Braze user.",
          };
        }
      }

      throw error;
    }
  }

  async listAccessOptions(): Promise<BrazeAccessOptions> {
    const permissionSets = new Set<string>();
    const endpointSources = new Set<string>();
    const warnings: string[] = [];

    const permissionEndpoints = new Set<string>();

    const resourceTypes = await this.listResourceTypes(warnings);
    for (const resourceType of resourceTypes) {
      const endpoint = this.normalizeEndpoint(resourceType.endpoint ?? resourceType.name ?? resourceType.id ?? "");
      if (!endpoint) {
        continue;
      }

      const haystack = `${resourceType.id ?? ""} ${resourceType.name ?? ""} ${resourceType.endpoint ?? ""} ${resourceType.description ?? ""}`.toLowerCase();
      if (
        haystack.includes("permission")
        || haystack.includes("entitlement")
        || haystack.includes("role")
      ) {
        permissionEndpoints.add(endpoint);
      }
    }

    for (const fallback of ["PermissionSets", "PermissionSet", "Roles", "Entitlements"]) {
      permissionEndpoints.add(fallback);
    }

    for (const endpoint of permissionEndpoints) {
      const resources = await this.tryListEndpoint(endpoint, warnings);
      if (resources.length === 0) {
        continue;
      }

      endpointSources.add(endpoint);
      this.collectOptionValues(resources, permissionSets, ["permission", "entitlement", "role"], true);
    }

    if (permissionSets.size === 0) {
      const userResources = await this.tryListEndpoint("Users?count=100", warnings);
      if (userResources.length > 0) {
        endpointSources.add("Users?count=100");
        this.collectOptionValues(
          userResources,
          permissionSets,
          ["permission", "entitlement", "role"],
          false,
        );
      }
    }

    if (permissionSets.size === 0) {
      warnings.push(
        "No permission sets were discovered via SCIM. Enter permission set names manually (for example: Marketing Team).",
      );
    }

    return {
      permissionSets: [...permissionSets].sort((a, b) => a.localeCompare(b)),
      endpointSources: [...endpointSources],
      warnings,
    };
  }

  private readOptionalValue(raw: string | undefined): string | undefined {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    return trimmed.length > 0 ? trimmed : undefined;
  }

  private async findUserByEmail(email: string): Promise<ScimUser | null> {
    const normalizedEmail = email.trim().toLowerCase();
    const encodedEmail = this.toScimStringLiteral(normalizedEmail);
    const filters = [
      `userName eq ${encodedEmail}`,
      `emails.value eq ${encodedEmail}`,
    ];

    for (const filter of filters) {
      const match = await this.findUserByFilter(filter, normalizedEmail);
      if (match) {
        return match;
      }
    }

    const pagedMatch = await this.findUserByListing(normalizedEmail);
    if (pagedMatch) {
      return pagedMatch;
    }

    return null;
  }

  private async createUser(user: CsvUserRow): Promise<void> {
    const permissions = this.buildPermissions(user.permissionSets, user.workspace);
    const payload = {
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
      userName: user.email,
      name: {
        givenName: user.firstName,
        familyName: user.lastName,
      },
      department: this.normalizeDepartment(user.department),
      permissions,
    };

    await this.request("Users", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  private async updateUser(userId: string, user: CsvUserRow): Promise<void> {
    const userPath = `Users/${encodeURIComponent(userId)}`;
    const existing = await this.getUserById(userId).catch((error: unknown) => {
      if (error instanceof BrazeApiError && (error.status === 404 || error.status === 405)) {
        return { id: userId } as ScimUser;
      }
      throw error;
    });
    const normalizedDepartment = this.normalizeDepartment(user.department);
    const permissions = this.buildPermissions(user.permissionSets, user.workspace, existing.permissions);

    const payload = {
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
      department: normalizedDepartment,
      name: {
        givenName: user.firstName,
        familyName: user.lastName,
      },
      permissions,
    };

    try {
      await this.request(userPath, {
        method: "PUT",
        body: JSON.stringify(payload),
      });
    } catch (error) {
      if (error instanceof BrazeApiError && error.status === 400) {
        const appGroupDebug = Array.isArray(permissions.appGroup)
          ? permissions.appGroup.map((group) => ({
            appGroupId: group.appGroupId,
            appGroupName: group.appGroupName,
            appGroupPermissionsCount: group.appGroupPermissions?.length ?? 0,
            appGroupPermissionSetsCount: group.appGroupPermissionSets?.length ?? 0,
          }))
          : [];
        throw new Error(
          `PUT schema validation failed for ${user.email}. workspace=${user.workspace}; department=${normalizedDepartment}; permission_sets=${user.permissionSets.join("|")}; appGroup=${JSON.stringify(appGroupDebug)}; Braze=${error.details}`,
        );
      }

      throw error;
    }
  }

  private async getUserById(userId: string): Promise<ScimUser> {
    return this.request<ScimUser>(`Users/${encodeURIComponent(userId)}`, {
      method: "GET",
      headers: { Accept: "application/json" },
    });
  }

  private buildPermissions(
    permissionSetValues: string[],
    rowWorkspace: string,
    existing?: ScimPermissions,
  ): ScimPermissions {
    const normalizedValues = permissionSetValues
      .map((value) => value.trim())
      .filter((value) => value.length > 0);

    const companyPermissions = this.normalizeStringArray(existing?.companyPermissions);
    const existingRoles = this.normalizeRoles(existing?.roles);
    const existingAppGroups = this.normalizeAppGroups(existing?.appGroup);
    const targetAppGroups = this.selectTargetAppGroups(existingAppGroups, rowWorkspace);

    if (targetAppGroups.length === 0) {
      throw new Error(
        "Cannot assign permission sets without app group context. Ensure the CSV workspace column contains the exact Braze workspace name.",
      );
    }

    if (this.permissionAssignmentAttribute === "roles") {
      const targetGroup = targetAppGroups[0];
      const roleAssignments: ScimRoleAssignment[] = normalizedValues.map((roleName) => {
        const role: ScimRoleAssignment = { roleName };
        if (targetGroup.appGroupName) {
          role.appGroupName = targetGroup.appGroupName;
        }
        return role;
      });

      return this.buildPermissionsPayload(
        companyPermissions,
        roleAssignments,
        targetAppGroups.map((group) => this.cleanAppGroupForRequest(group)),
      );
    }

    if (this.permissionAssignmentAttribute === "entitlements") {
      const updatedAppGroups = targetAppGroups.map((group) =>
        this.cleanAppGroupForRequest({
          appGroupName: group.appGroupName,
          appGroupPermissions: normalizedValues,
        }),
      );

      return this.buildPermissionsPayload(companyPermissions, existingRoles, updatedAppGroups);
    }

    const permissionSetAssignments = normalizedValues.map((appGroupPermissionSetName) => ({
      appGroupPermissionSetName,
    }));

    const updatedAppGroups = targetAppGroups.map((group) =>
      this.cleanAppGroupForRequest({
        appGroupName: group.appGroupName,
        appGroupPermissionSets: permissionSetAssignments,
      }),
    );

    return this.buildPermissionsPayload(companyPermissions, existingRoles, updatedAppGroups);
  }

  private buildPermissionsPayload(
    companyPermissions: string[],
    roles: ScimRoleAssignment[],
    appGroup: ScimAppGroupAssignment[],
  ): ScimPermissions {
    const payload: ScimPermissions = {};

    if (companyPermissions.length > 0) {
      payload.companyPermissions = companyPermissions;
    }

    if (roles.length > 0) {
      payload.roles = roles;
    }

    if (appGroup.length > 0) {
      payload.appGroup = appGroup;
    }

    return payload;
  }

  private selectTargetAppGroups(
    existingAppGroups: ScimAppGroupAssignment[],
    rowWorkspace: string,
  ): ScimAppGroupAssignment[] {
    const workspaceName = rowWorkspace.trim();
    if (workspaceName) {
      const workspaceMatch = existingAppGroups.find((group) => {
        const groupName = typeof group.appGroupName === "string" ? group.appGroupName.trim() : "";
        return groupName.toLowerCase() === workspaceName.toLowerCase();
      });
      if (workspaceMatch) {
        return [this.cleanAppGroupForRequest({ ...workspaceMatch, appGroupName: workspaceName })];
      }

      return [this.cleanAppGroupForRequest({ appGroupName: workspaceName })];
    }

    const hasConfiguredAppGroup = Boolean(this.appGroupId || this.appGroupName);

    if (hasConfiguredAppGroup) {
      const configuredMatch = existingAppGroups.find((group) => {
        if (this.appGroupId && group.appGroupId === this.appGroupId) {
          return true;
        }
        if (this.appGroupName && group.appGroupName === this.appGroupName) {
          return true;
        }
        return false;
      });

      if (configuredMatch) {
        return [configuredMatch];
      }

      const configuredSeed = this.buildSeedAppGroup();
      if (configuredSeed) {
        return [configuredSeed];
      }
    }

    if (existingAppGroups.length > 0) {
      return [existingAppGroups[0]];
    }

    const fallbackSeed = this.buildSeedAppGroup();
    if (fallbackSeed) {
      return [fallbackSeed];
    }

    return [];
  }

  private buildSeedAppGroup(): ScimAppGroupAssignment | null {
    if (!this.appGroupId && !this.appGroupName) {
      return null;
    }

    return this.cleanAppGroupForRequest({
      appGroupId: this.appGroupId,
      appGroupName: this.appGroupName,
    });
  }

  private cleanAppGroupForRequest(appGroup: ScimAppGroupAssignment): ScimAppGroupAssignment {
    const cleaned: ScimAppGroupAssignment = {};

    if (typeof appGroup.appGroupName === "string" && appGroup.appGroupName.trim()) {
      cleaned.appGroupName = appGroup.appGroupName.trim();
    }

    const permissions = this.normalizeStringArray(appGroup.appGroupPermissions);
    if (permissions.length > 0) {
      cleaned.appGroupPermissions = permissions;
    }

    const permissionSets = this.normalizePermissionSets(appGroup.appGroupPermissionSets);
    if (permissionSets.length > 0) {
      cleaned.appGroupPermissionSets = permissionSets;
    }

    return cleaned;
  }

  private normalizeAppGroups(rawGroups: ScimAppGroupAssignment[] | undefined): ScimAppGroupAssignment[] {
    if (!Array.isArray(rawGroups)) {
      return [];
    }

    return rawGroups
      .filter((group): group is ScimAppGroupAssignment => isPlainObject(group))
      .map((group) => this.normalizeAppGroup(group))
      .filter((group) => {
        const hasIdentity = Boolean(group.appGroupId || group.appGroupName);
        const hasAssignments = Boolean(
          (group.appGroupPermissions && group.appGroupPermissions.length > 0)
          || (group.appGroupPermissionSets && group.appGroupPermissionSets.length > 0),
        );
        return hasIdentity || hasAssignments;
      });
  }

  private normalizeRoles(rawRoles: ScimRoleAssignment[] | undefined): ScimRoleAssignment[] {
    if (!Array.isArray(rawRoles)) {
      return [];
    }

    return rawRoles
      .filter((role) => isPlainObject(role))
      .map((role) => {
        const normalized: ScimRoleAssignment = {};
        if (typeof role.roleName === "string" && role.roleName.trim()) {
          normalized.roleName = role.roleName.trim();
        }
        const idCandidate = typeof role.roleId === "string" ? role.roleId : role.roleID;
        if (typeof idCandidate === "string" && idCandidate.trim()) {
          normalized.roleId = idCandidate.trim();
        }
        return normalized;
      })
      .filter((role) => role.roleName || role.roleId);
  }

  private normalizeAppGroup(raw: ScimAppGroupAssignment | undefined): ScimAppGroupAssignment {
    if (!raw) {
      return {};
    }

    const normalized: ScimAppGroupAssignment = {};

    const appGroupPermissions = this.normalizeStringArray(raw.appGroupPermissions);
    if (appGroupPermissions.length > 0) {
      normalized.appGroupPermissions = appGroupPermissions;
    }

    const appGroupPermissionSets = this.normalizePermissionSets(raw.appGroupPermissionSets);
    if (appGroupPermissionSets.length > 0) {
      normalized.appGroupPermissionSets = appGroupPermissionSets;
    }

    if (typeof raw.appGroupName === "string" && raw.appGroupName.trim()) {
      normalized.appGroupName = raw.appGroupName.trim();
    }

    if (typeof raw.appGroupId === "string" && raw.appGroupId.trim()) {
      normalized.appGroupId = raw.appGroupId.trim();
    }

    return normalized;
  }

  private normalizePermissionSets(
    rawSets: ScimPermissionSetAssignment[] | undefined,
  ): ScimPermissionSetAssignment[] {
    if (!Array.isArray(rawSets)) {
      return [];
    }

    return rawSets
      .map((entry) => {
        const normalized: ScimPermissionSetAssignment = {};
        if (typeof entry?.appGroupPermissionSetName === "string" && entry.appGroupPermissionSetName.trim()) {
          normalized.appGroupPermissionSetName = entry.appGroupPermissionSetName.trim();
        }
        const idCandidate =
          typeof entry?.appGroupPermissionSetId === "string"
            ? entry.appGroupPermissionSetId
            : entry?.appGroupPermissionSetID;
        if (typeof idCandidate === "string" && idCandidate.trim()) {
          normalized.appGroupPermissionSetId = idCandidate.trim();
        }
        const permissions = this.normalizeStringArray(entry?.permissions);
        if (permissions.length > 0) {
          normalized.permissions = permissions;
        }
        return normalized;
      })
      .filter((entry) => entry.appGroupPermissionSetName || entry.appGroupPermissionSetId);
  }

  private normalizeStringArray(values: string[] | undefined): string[] {
    if (!Array.isArray(values)) {
      return [];
    }

    return values
      .map((value) => (typeof value === "string" ? value.trim() : ""))
      .filter((value) => value.length > 0);
  }

  private normalizeDepartment(rawDepartment: string): string {
    const trimmed = rawDepartment.trim();
    if (!trimmed) {
      throw new Error('Missing department. Use a valid Braze SCIM department string.');
    }

    const key = trimmed
      .toLowerCase()
      .replace(/[^a-z]/g, "");

    const mapped = DEPARTMENT_MAP[key] ?? trimmed;
    if (VALID_DEPARTMENT_CODES.has(mapped)) {
      return mapped;
    }

    throw new Error(
      `Invalid department "${rawDepartment}". Use one of: agency, bi, c_suite, engineering, finance, marketing, pm (or UI labels like "Marketing / Editorial").`,
    );
  }

  private async findUserByFilter(filter: string, normalizedEmail: string): Promise<ScimUser | null> {
    const encodedFilter = encodeURIComponent(filter);

    try {
      const response = await this.request<ScimListResponse<ScimUser>>(`Users?filter=${encodedFilter}`, {
        method: "GET",
        headers: { Accept: "application/json" },
      });
      return this.pickUserByEmail(response, normalizedEmail);
    } catch (error) {
      if (error instanceof BrazeApiError && (error.status === 400 || error.status === 404 || error.status === 405)) {
        return null;
      }
      throw error;
    }
  }

  private async findUserByListing(normalizedEmail: string): Promise<ScimUser | null> {
    const pageSize = 100;
    let startIndex = 1;

    for (let page = 0; page < 10; page += 1) {
      try {
        const response = await this.request<ScimListResponse<ScimUser>>(
          `Users?startIndex=${startIndex}&count=${pageSize}`,
          {
            method: "GET",
            headers: { Accept: "application/json" },
          },
        );
        const resources = this.extractUsers(response);
        const exactMatch = resources.find((resource) => this.matchesEmail(resource, normalizedEmail));
        if (exactMatch) {
          return exactMatch;
        }

        const itemsPerPage = response.itemsPerPage ?? resources.length;
        const totalResults = response.totalResults ?? resources.length;
        if (resources.length === 0 || itemsPerPage <= 0 || startIndex + itemsPerPage > totalResults) {
          return null;
        }

        startIndex += itemsPerPage;
      } catch (error) {
        if (error instanceof BrazeApiError && (error.status === 400 || error.status === 404 || error.status === 405)) {
          return null;
        }
        throw error;
      }
    }

    return null;
  }

  private pickUserByEmail(response: ScimListResponse<ScimUser>, normalizedEmail: string): ScimUser | null {
    const resources = this.extractUsers(response);
    const exactMatch = resources.find((resource) => this.matchesEmail(resource, normalizedEmail));
    return exactMatch ?? resources[0] ?? null;
  }

  private extractUsers(response: ScimListResponse<ScimUser>): ScimUser[] {
    return response.Resources ?? response.items ?? response.results ?? response.data ?? [];
  }

  private matchesEmail(user: ScimUser, normalizedEmail: string): boolean {
    const userName = user.userName?.trim().toLowerCase();
    if (userName === normalizedEmail) {
      return true;
    }

    const hasEmailMatch = (user.emails ?? []).some((entry) => {
      const value = typeof entry.value === "string" ? entry.value.trim().toLowerCase() : "";
      return value === normalizedEmail;
    });

    return hasEmailMatch;
  }

  private toScimStringLiteral(rawValue: string): string {
    const escaped = rawValue.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return `"${escaped}"`;
  }

  private normalizePermissionAssignmentAttribute(rawValue: string | undefined): PermissionAssignmentAttribute {
    const normalized = rawValue
      ?.trim()
      .toLowerCase()
      .replace(/[^a-z]/g, "");

    if (normalized === "roles" || normalized === "role") {
      return "roles";
    }

    if (normalized === "entitlements" || normalized === "entitlement") {
      return "entitlements";
    }

    return "permissionSets";
  }

  private async listResourceTypes(warnings: string[]): Promise<ScimResourceType[]> {
    try {
      const response = await this.request<ScimListResponse<ScimResourceType>>("ResourceTypes", {
        method: "GET",
      });
      return this.extractResourceList(response) as ScimResourceType[];
    } catch (error) {
      if (error instanceof BrazeApiError && (error.status === 401 || error.status === 403)) {
        throw error;
      }
      if (error instanceof BrazeApiError && error.status === 404) {
        return [];
      }
      warnings.push(`ResourceTypes lookup failed: ${formatBrazeError(error)}`);
      return [];
    }
  }

  private async tryListEndpoint(path: string, warnings: string[]): Promise<unknown[]> {
    try {
      const response = await this.request<unknown>(path, { method: "GET" });
      return this.extractResourceList(response);
    } catch (error) {
      if (error instanceof BrazeApiError && (error.status === 401 || error.status === 403)) {
        throw error;
      }
      if (error instanceof BrazeApiError && error.status === 404) {
        return [];
      }
      warnings.push(`${path} lookup failed: ${formatBrazeError(error)}`);
      return [];
    }
  }

  private extractResourceList(response: unknown): unknown[] {
    if (Array.isArray(response)) {
      return response;
    }

    if (!isPlainObject(response)) {
      return [];
    }

    const record = response as Record<string, unknown>;
    for (const key of ["Resources", "resources", "items", "results", "data"]) {
      if (Array.isArray(record[key])) {
        return record[key] as unknown[];
      }
    }

    return [];
  }

  private collectOptionValues(
    resources: unknown[],
    target: Set<string>,
    hints: string[],
    endpointIsRelevant: boolean,
  ): void {
    for (const resource of resources) {
      if (typeof resource === "string") {
        const normalized = this.normalizeOptionValue(resource);
        if (normalized) {
          target.add(normalized);
        }
        continue;
      }

      if (!isPlainObject(resource)) {
        continue;
      }

      const record = resource as Record<string, unknown>;

      for (const key of LABEL_KEYS) {
        const value = record[key] ?? record[key.toLowerCase()];
        if (typeof value !== "string") {
          continue;
        }
        const normalized = this.normalizeOptionValue(value);
        if (normalized) {
          target.add(normalized);
        }
      }

      for (const [key, value] of Object.entries(record)) {
        const keyLower = key.toLowerCase();
        const keyHasHint = hints.some((hint) => keyLower.includes(hint));
        if (!endpointIsRelevant && !keyHasHint) {
          continue;
        }
        this.collectNestedOptionValues(value, target, hints, 0, keyHasHint || endpointIsRelevant);
      }
    }
  }

  private collectNestedOptionValues(
    value: unknown,
    target: Set<string>,
    hints: string[],
    depth: number,
    captureValue: boolean,
  ): void {
    if (depth > 4 || value == null) {
      return;
    }

    if (typeof value === "string") {
      if (!captureValue) {
        return;
      }
      const normalized = this.normalizeOptionValue(value);
      if (normalized) {
        target.add(normalized);
      }
      return;
    }

    if (Array.isArray(value)) {
      for (const item of value) {
        this.collectNestedOptionValues(item, target, hints, depth + 1, captureValue);
      }
      return;
    }

    if (!isPlainObject(value)) {
      return;
    }

    const record = value as Record<string, unknown>;
    for (const key of LABEL_KEYS) {
      const candidate = record[key] ?? record[key.toLowerCase()];
      if (typeof candidate !== "string") {
        continue;
      }
      const normalized = this.normalizeOptionValue(candidate);
      if (normalized) {
        target.add(normalized);
      }
    }

    for (const [key, item] of Object.entries(record)) {
      const keyLower = key.toLowerCase();
      const keyHasHint = hints.some((hint) => keyLower.includes(hint));
      this.collectNestedOptionValues(item, target, hints, depth + 1, captureValue || keyHasHint);
    }
  }

  private normalizeEndpoint(raw: string): string {
    const value = raw.trim();
    if (!value) {
      return "";
    }
    return value.replace(/^\/+/, "");
  }

  private normalizeOptionValue(raw: string): string | null {
    const value = raw.trim();
    if (!value) {
      return null;
    }
    if (/^urn:/i.test(value) || /^https?:\/\//i.test(value)) {
      return null;
    }
    if (value.includes("@")) {
      return null;
    }
    return value;
  }

  private async request<T = unknown>(
    path: string,
    init: {
      method: "GET" | "POST" | "PUT";
      body?: string;
      headers?: Record<string, string>;
    },
  ): Promise<T> {
    const targetUrl = new URL(path, this.baseUrl);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      "X-Request-Origin": this.requestOrigin,
      Accept: "application/json",
      ...init.headers,
    };

    if (init.body) {
      headers["Content-Type"] = "application/json";
    }

    const response = await fetch(targetUrl, {
      method: init.method,
      headers,
      body: init.body,
    });

    if (!response.ok) {
      const details = await response.text();
      throw new BrazeApiError(
        response.status,
        `Braze request failed with status ${response.status} (${init.method} ${targetUrl.pathname}).`,
        details,
      );
    }

    if (response.status === 204) {
      return undefined as T;
    }

    return (await response.json()) as T;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function formatBrazeError(error: unknown): string {
  if (error instanceof BrazeApiError) {
    return `${error.message} ${error.details}`.trim();
  }

  if (error instanceof Error) {
    return error.message;
  }

  return "Unknown error";
}
