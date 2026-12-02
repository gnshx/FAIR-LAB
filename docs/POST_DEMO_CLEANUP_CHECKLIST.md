# FairLab Post-Demo Production Cleanup Checklist

Use this checklist **before** the professor's demonstration to keep demo data isolated from real students, and **immediately after** the professor approves the demonstration to harden production on the FairLab server.

---

## Phase 1: Before the Professor's Demo (Isolation & Safety)

1. **Restrict network access while demo credentials exist**
   - Keep the FairLab server limited to the campus / authorized subnet until demo mode is turned off and admin passwords are rotated.
2. **Enable demo mode only for the demo window**
   - On the FairLab server, set `FAIRLAB_DEMO_MODE=1` in `~/fairlab/.env` (with `NODE_ENV=production`) and restart PM2 (`pm2 restart all --update-env`).
   - Verify `GET /health` returns `"demoMode": true`.
3. **Prepare isolated demo accounts & bookings (do not modify real student data)**
   - Run:
     ```bash
     cd ~/fairlab
     read -rs -p 'Demo password (12+ characters): ' FAIRLAB_DEMO_PASSWORD; echo
     export FAIRLAB_DEMO_PASSWORD
     FAIRLAB_DEMO_MODE=1 node backend/scripts/prepare-demo.js
     unset FAIRLAB_DEMO_PASSWORD
     ```
   - This creates `demo.student@iitbhilai.ac.in`, `demo.admin@iitbhilai.ac.in`, `demo.gate@iitbhilai.ac.in`, and a `DEMO-*` booking + QR pass without altering real students' bookings or fairness scores.
4. **Verify all 5 demo workflows end-to-end**
   - Sign in as `demo.student@iitbhilai.ac.in` → book a seat on `/book` → view QR pass on `/bookings`.
   - Switch/sign in as `demo.admin@iitbhilai.ac.in` → inspect `/overview` and `/allocation` (batch allocation queue).
   - Switch/sign in as `demo.gate@iitbhilai.ac.in` (or `accessdesk.l106@iitbhilai.ac.in`) → verify QR token & check in on `/access`.

---

## Phase 2: Immediately After the Professor Approves the Demo

Execute these 7 steps in order on the FairLab server:

- [ ] **1. Take a fresh PostgreSQL backup (and verify restore)**
  ```bash
  cd ~/fairlab
  npm run db:backup -- ~/fairlab-pre-cleanup-$(date +%Y%m%dT%H%M%SZ).dump
  ```

- [ ] **2. Disable demo mode in production**
  - Remove `FAIRLAB_DEMO_MODE=1` (or set `FAIRLAB_DEMO_MODE=0`) in `~/fairlab/.env`, ensure `NODE_ENV=production`, and restart PM2:
    ```bash
    pm2 restart all --update-env
    ```
  - Confirm `curl -s http://127.0.0.1:5000/health` shows `"demoMode": false`.

- [ ] **3. Verify demo login & account-switch endpoints are disabled**
  - `GET /api/auth/users` → must return `403`
  - `POST /api/auth/switch-user` → must return `403`
  - `GET /api/access/sample-pass` → must return `404`
  - Login page (`/?login=1`) must not display demo quick-login buttons.

- [ ] **4. Rotate all three administrator passwords**
  ```bash
  cd ~/fairlab
  FAIRLAB_NEW_PASSWORD='<strong-12+-char-password>' node backend/scripts/set-password.js aksharma@iitbhilai.ac.in
  FAIRLAB_NEW_PASSWORD='<strong-12+-char-password>' node backend/scripts/set-password.js ssen@iitbhilai.ac.in
  FAIRLAB_NEW_PASSWORD='<strong-12+-char-password>' node backend/scripts/set-password.js accessdesk.l106@iitbhilai.ac.in
  ```

- [ ] **5. Review and remove the 425 `L106-SEED-*` bookings, `DEMO-*` fixtures, and seed accounts**
  - First dry-run to inspect dependency counts (`entry_logs`, `access_passes`, `allocation_history`, `student_fairness`):
    ```bash
    cd ~/fairlab
    node backend/scripts/post-demo-cleanup.js --dry-run
    ```
  - Then execute cleanup (and clear any remaining `demo` password hashes on non-admin accounts):
    ```bash
    node backend/scripts/post-demo-cleanup.js --execute --clear-demo-passwords
    ```

- [ ] **6. Verify production authentication & authorization**
  - Confirm `POST /api/auth/login` with password `demo` returns `401` for admin and student accounts.
  - Confirm admin login with the new password succeeds and `npm run smoke:prod` passes.

- [ ] **7. Keep automated backups & test restoration**
  - Verify automated `pg-backup.sh` cron/timer is active and periodically test restoring a dump into a scratch database using `backend/scripts/pg-restore.sh`.
