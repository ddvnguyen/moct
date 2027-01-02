# Patched Termix image (M-1221): host key last-verified touch must not bump
# host.updatedAt, otherwise approving a held run fails with
# "The host or plugin changed after this was requested".
FROM ghcr.io/termix-ssh/termix:26.12.2-full

# Fail the build if the target line is absent or not unique, so a base image
# change cannot silently skip the patch.
RUN node -e 'const fs=require("fs");const p="/app/dist/backend/backend/database/repositories/host-resolution-repository.js";const s=fs.readFileSync(p,"utf8");const old="            .set({ hostKeyLastVerified: now, updatedAt: sql `CURRENT_TIMESTAMP` })";const neu="            .set({ hostKeyLastVerified: now })";if(s.indexOf(old)===-1){console.error("target line not found");process.exit(1);}if(s.indexOf(old)!==s.lastIndexOf(old)){console.error("target line not unique");process.exit(1);}fs.writeFileSync(p,s.replace(old,neu));console.log("patched host-resolution-repository.js");' 
