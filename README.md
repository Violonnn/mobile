DisasterLink
Unified Disaster Reporting and Response Coordination

https://github.com/user-attachments/assets/1ba7f998-271d-4c71-be50-8eb6bcda05cc

DisasterLink is a mobile application developed for Minglanilla, Cebu, that connects residents and local authorities through a single platform for reporting incidents, coordinating responses, and following official updates.
How It Works
Imagine a resident encounters a flooded road.
1. Report — The resident submits the incident with its location and supporting photos or videos. If connectivity is interrupted, the application queues the report for retry.
2. Verify — Barangay officials review the submitted information and identify related reports.
3. Coordinate — Officials manage the incident locally or request municipal assistance when necessary.
4. Update — Residents can follow official updates until the incident is resolved.
Built Around Community Needs
In a needs assessment conducted in Barangays Tungkil and Manduang, 22 out of 30 residents reported lacking a direct digital channel for reporting incidents to local authorities.

DisasterLink was developed through consultations with local disaster management personnel, municipal command personnel, and barangay officials.

First-time setup
Install Latest Node
npm run setup
npm start

Troubleshooting
Run the health check at any time:

npm run doctor
If setup fails, fix the first error printed by npm ci. Do not copy node_modules between computers and do not commit it. Prefer cloning outside OneDrive to avoid file-locking and partial-sync issues.

The application has undergone simulated user acceptance testing with 18 participants, identifying opportunities to improve usability before operational deployment.
Technology Stack
Category	Technologies
Mobile	React Native, Expo, TypeScript
Backend	Supabase, Edge Functions
Database	PostgreSQL
Mapping	OpenStreetMap
Continuous Integration	GitHub Actions

## Current Status

DisasterLink is under active development. A separate development branch is being used to improve scalability, maintainability, code readability, security, accessibility, and data integrity.
