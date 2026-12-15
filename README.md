# DisasterLink
### Unified Disaster Reporting and Response Coordination

https://github.com/user-attachments/assets/1ba7f998-271d-4c71-be50-8eb6bcda05cc

DisasterLink is a mobile application developed for Minglanilla, Cebu, that connects residents and local authorities through a centralized platform for reporting incidents, coordinating emergency responses, and following official updates.

## How It Works

Imagine a resident encounters a flooded road. How does the incident reach the appropriate authorities?

1. **Report** — The resident submits an incident with its location and supporting photos or videos. If connectivity is interrupted, the application queues the report and retries once the connection is restored.

2. **Verify** — Barangay officials review the submitted information, assess the evidence, and identify related reports.

3. **Coordinate** — Officials manage the incident locally or request municipal assistance when necessary.

4. **Update** — Residents can monitor official progress updates until the incident is resolved.

## Built Around Community Needs

In a needs assessment conducted in Barangays Tungkil and Manduang, **22 out of 30 residents (73.3%)** reported lacking a direct digital channel for reporting incidents to local authorities.

These findings helped shape the application's requirements, alongside consultations with:

- Municipal Disaster Risk Reduction and Management Office (MDRRMO)
- Minglanilla Traffic Command (MITCOM)
- Barangay Ward II officials

### Testing and Validation

DisasterLink underwent simulated User Acceptance Testing (UAT) with 18 participants to evaluate its usability and reporting workflows.

| Participants | Count |
| --- | ---: |
| Residents | 8 |
| Barangay Personnel | 5 |
| MITCOM Personnel | 5 |
| **Total** | **18** |

The evaluation identified opportunities to improve navigation, report verification, and response coordination before operational deployment.

## Technology Stack

| Category | Technologies |
| --- | --- |
| Mobile Development | React Native, Expo, TypeScript |
| Backend Services | Supabase, Edge Functions |
| Database | PostgreSQL |
| Authentication | Supabase Auth |
| Media Storage | Supabase Storage |
| Mapping | OpenStreetMap |
| Continuous Integration | GitHub Actions |

## Current Status

DisasterLink is under active development. A separate development branch is dedicated to improving software quality, with a focus on:

- Scalability and performance
- Code readability and maintainability
- Security and data privacy
- Accessibility and usability
- Data integrity and reliability

[View Development Branch](https://github.com/Violonnn/mobile/tree/experimental-UIUX)

## Development

<details>
<summary><strong>Installation and Setup</strong></summary>

### Prerequisites

- Node.js (use the version specified in `.nvmrc`)
- npm
- Git

### 1. Clone the repository

```bash
git clone https://github.com/Violonnn/mobile.git
cd mobile
```

### 2. Switch to the development branch

```bash
git switch experimental-UIUX
```

### 3. Install dependencies

```bash
npm run setup
```

The setup process installs dependencies and verifies project configuration, dependency compatibility, and required assets.

### 4. Start the application

```bash
npm start
```

</details>

<details>
<summary><strong>Testing and Code Quality</strong></summary>

### Project health check

```bash
npm run doctor
```

### Automated tests

```bash
npm test
```

### Type checking

```bash
npm run typecheck
```

### Code linting

```bash
npm run lint
```

Continuous integration workflows automate code checks, database validation, and application bundle verification.

</details>

<details>
<summary><strong>Troubleshooting</strong></summary>

If installation or startup fails:

- Run `npm run doctor` to identify configuration issues.
- Resolve the first error reported by `npm ci`.
- Verify that the required Node.js version is installed.
- Avoid copying `node_modules` between computers.
- Clone the repository outside OneDrive to prevent file-locking and synchronization issues.

</details>

---

Developed as a capstone project at **St. Cecilia's College – Cebu, Inc.**
