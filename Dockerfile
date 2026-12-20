# ==============================================================================
# DevFix AI Platform — Production Multi-Stage Dockerfile
# ==============================================================================

# ------------------------------------------------------------------------------
# Stage 1: Build Frontend & Backend Production Bundles
# ------------------------------------------------------------------------------
FROM node:22-alpine AS builder
WORKDIR /app

# Deterministic build dependency installation
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

# Copy source and produce optimized production bundles
COPY . .
RUN npm run build

# ------------------------------------------------------------------------------
# Stage 2: Production Runtime
# ------------------------------------------------------------------------------
FROM node:22-slim AS runner
WORKDIR /app

# Optional PyTorch Transformer Lab dependencies (off by default for lean builds)
ARG INSTALL_PYTHON_LAB=false

# 1. System packages: Install Python runtime, venv tooling, and curl for healthchecks
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-pip \
    python3-venv \
    curl \
    && rm -rf /var/lib/apt/lists/*

# 2. Virtual Environment Configuration (Resolves PEP 668 'externally-managed-environment')
RUN python3 -m venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH" \
    PYTHONUNBUFFERED=1

# 3. Optional Python Dependencies (PyTorch CPU + Matplotlib for Transformer Lab)
COPY requirements.txt ./
RUN if [ "$INSTALL_PYTHON_LAB" = "true" ]; then \
      pip install --no-cache-dir --upgrade pip && \
      pip install --no-cache-dir torch --index-url https://download.pytorch.org/whl/cpu && \
      pip install --no-cache-dir -r requirements.txt; \
    fi

# 4. Process Security: Create dedicated unprivileged non-root user
RUN groupadd -g 1001 devfixgroup && \
    useradd -u 1001 -g devfixgroup -m -s /bin/bash devfixuser

RUN chown -R devfixuser:devfixgroup /opt/venv

# 5. Node.js Production Dependencies: Deterministic installation via npm ci
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

# 6. Application Code: Copy built bundles and required runtime metadata/scripts
COPY --chown=devfixuser:devfixgroup --from=builder /app/dist ./dist
COPY --chown=devfixuser:devfixgroup transformer-lab ./transformer-lab
COPY --chown=devfixuser:devfixgroup docs ./docs
COPY --chown=devfixuser:devfixgroup data/demo-repos ./data/demo-repos

# 7. Directory Setup: Ensure data and scratchpads exist cleanly without baked runtime state
RUN mkdir -p /app/data /tmp/devfix_sandboxes && \
    chown -R devfixuser:devfixgroup /app /tmp/devfix_sandboxes

USER devfixuser

ENV NODE_ENV=production
ENV PORT=3000

EXPOSE 3000

# Container Healthcheck verifying the active /api/health endpoint
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -f http://localhost:3000/api/health || exit 1

# Launch bundled production server
CMD ["node", "dist/server.js"]
