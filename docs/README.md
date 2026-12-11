# Spaceborn Documentation Hub

Welcome to the **Spaceborn Documentation Hub**. This directory contains the complete source of truth, operational guides, and architectural references for the platform.

---

## 📚 Document Index

### 🚀 Getting Started on a New Computer
- [**`NEW_MACHINE_SETUP.md`**](./NEW_MACHINE_SETUP.md)  
  *Read this first if setting up a new computer tomorrow!*  
  Covers software prerequisites (Node.js, Git, AWS CLI, SSM Plugin, Terraform), cloning, local development, running tests, and connecting to AWS.

### 🏛️ Complete System Architecture & Deep Dive
- [**`FULL_SYSTEM_REFERENCE.md`**](./FULL_SYSTEM_REFERENCE.md)  
  The definitive technical manual: monorepo workspaces, PostgreSQL schema, 100-item catalog across 4 cities, security model, and AWS resource specifications.

### 🛡️ Authentication & Role Breakdown
- [**`AUTH_AND_INFRASTRUCTURE.md`**](./AUTH_AND_INFRASTRUCTURE.md)  
  Detailed guide on how **Customer**, **Vendor**, and **Admin** authenticate, sign-in endpoints, Air-Gapped SSM tunnel access, and developer whitelist fallback logic.

### 🔒 Security Review (December 2026)
- [**`security-review/`**](./security-review/README.md)  
  Findings, fixes by commit, open items, and a handoff for whoever continues the work.

### 🗺️ Visual Architecture Diagram
- [**`architecture.svg`**](./architecture.svg)  
  High-resolution SVG diagram of the 4-tier AWS infrastructure layout.

---

## ⚡ Quick Command Reference

| Task | Command |
| :--- | :--- |
| **Install Dependencies** | `npm install` |
| **Run Locally** | `npm run dev` *(Storefront: 3000, Vendor: 3001, Admin: 3002, API: 4000)* |
| **Verify Code** | `npm run typecheck` |
| **Admin SSM Tunnel** | `ops/spaceborn.sh tunnel admin` |
| **Deploy to AWS** | `ops/spaceborn.sh deploy` |
| **Pause AWS Services** | `ops/spaceborn.sh stop` |
| **Total Cloud Teardown** | `./down.sh` |

---

## 🔑 Key Identities & Portals

| Role | Production Entry Point | Login Method | Authorized Email |
| :--- | :--- | :--- | :--- |
| **Customer** | `https://d2w4nxdybzrkls.cloudfront.net` | Google Sign-In | Any Google account |
| **Vendor** | Public ALB Port `8080` | Google / Email | Merchant Account |
| **Admin** | `http://localhost:8080` *(via SSM tunnel)* | Google Sign-In | Configured via `ADMIN_EMAILS` |
