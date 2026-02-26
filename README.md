# Braze Company Users Creator

This app imports a CSV and creates or updates Braze company users via SCIM.

## 1) What this app does

- Creates a user if email does not exist.
- Updates a user if email already exists.
- Uses CSV `workspace` value as `permissions.appGroup[].appGroupName`.
- Uses CSV `permission_sets` values for permission set assignment.

## 2) Prerequisites

You need:
- Node.js LTS (install from [https://nodejs.org](https://nodejs.org))
- A Braze SCIM token
- Your Braze SCIM endpoint (example: `https://rest.iad-07.braze.com/scim`)
- Your Braze Service origin (`X-Request-Origin`) exactly as configured in Braze

## 3) Open the project

In terminal, go to the project folder:

```bash
cd /path/to/braze-company-users-creator
```

## 4) Install packages

Run:

```bash
npm install
```

## 5) Start the app

Run:

```bash
npm run dev
```

Then open:

[http://localhost:3000](http://localhost:3000)

## 6) Prepare the CSV

Required columns:
- `first_name`
- `last_name`
- `email`
- `workspace`
- `department`
- `permission_sets`

Accepted header variants:
- `first_name`, `first name`, `firstname`
- `last_name`, `last name`, `lastname`
- `email`, `email address`
- `workspace`, `workspace_name`, `app_group_name`, `app group name`
- `department`, `team`
- `permission_sets`, `permission set`, `permission sets`, `permissions`

`permission_sets` format:
- Single: `Marketing Team`
- Multiple: `Marketing Team;Another Set`
- JSON array: `["Marketing Team","Another Set"]`

Department must be valid for Braze SCIM. Common accepted values:
- `agency`
- `bi`
- `c_suite`
- `engineering`
- `finance`
- `marketing`
- `pm`

Example CSV:

```csv
first_name,last_name,email,workspace,department,permission_sets
Jane,Doe,jane.doe@example.com,Workshop - Example,marketing,Marketing Team
John,Smith,john.smith@example.com,Workshop - Example,marketing,Marketing Team;Another Set
```

## 7) Run a dry run first

In the UI:
1. Fill `SCIM API endpoint`
2. Fill `SCIM token`
3. Fill `Service origin`
4. Upload CSV
5. Keep `Dry run` checked
6. Click `Import users`

Dry run validates without writing to Braze.

## 8) Run real import

1. Uncheck `Dry run`
2. Click `Import users`

Possible row statuses:
- `created`
- `updated`
- `failed`

## 9) Troubleshooting

### 401 Unauthorized

Check:
- SCIM token is valid
- endpoint region is correct
- Service origin exactly matches Braze SCIM settings

### 400 on PUT update

Check:
- `workspace` exactly matches Braze workspace name
- `permission_sets` values exist in Braze
- `department` is a valid SCIM value

### CSV validation failed

Check missing/invalid fields in the row:
- invalid email
- empty `workspace`
- empty `permission_sets`

## 10) Stop the app

In terminal: `Ctrl + C`

## 11) Useful commands

```bash
npm run dev
npm run build
npm run start
npm run typecheck
```
