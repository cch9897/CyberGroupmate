# ── Stage 1: Install dependencies (includes native module compilation) ──
FROM node:22-bookworm AS deps

# 墙内 npm 源拉不动，改用 npmmirror 国内镜像
ENV NPM_CONFIG_REGISTRY=https://registry.npmmirror.com

RUN sed -i \
      -e 's|http://deb.debian.org/debian-security|https://mirrors.tuna.tsinghua.edu.cn/debian-security|g' \
      -e 's|http://deb.debian.org/debian|https://mirrors.tuna.tsinghua.edu.cn/debian|g' \
      /etc/apt/sources.list.d/debian.sources && \
    apt-get -o Acquire::Retries=5 update && \
    apt-get install -y --no-install-recommends python3 make g++ && \
    rm -rf /var/lib/apt/lists/*
RUN npm install -g pnpm@11.3.0

WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches/ ./patches/
RUN pnpm install --frozen-lockfile

# ── Stage 2: Build dashboard UI ──
FROM node:22-bookworm AS ui-build
# 墙内 npm 源拉不动，改用 npmmirror 国内镜像
ENV NPM_CONFIG_REGISTRY=https://registry.npmmirror.com
RUN npm install -g pnpm@11.3.0
WORKDIR /app/src/dashboard/ui
COPY src/dashboard/ui/package.json src/dashboard/ui/pnpm-lock.yaml src/dashboard/ui/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY src/dashboard/ui/ ./
RUN pnpm run build

# ── Stage 3: Runtime ──
FROM node:22-bookworm

# 预装常用 CLI 工具（供 Agent bash 代码块使用）
# 构建环境经代理访问 http://deb.debian.org 会 502/超时，改用清华 https 镜像
RUN sed -i \
      -e 's|http://deb.debian.org/debian-security|https://mirrors.tuna.tsinghua.edu.cn/debian-security|g' \
      -e 's|http://deb.debian.org/debian|https://mirrors.tuna.tsinghua.edu.cn/debian|g' \
      /etc/apt/sources.list.d/debian.sources && \
    apt-get -o Acquire::Retries=5 update && \
    apt-get install -y --no-install-recommends \
    ffmpeg zip unzip wget curl jq imagemagick git ca-certificates \
    python3 python3-pip python3-venv python3-dev build-essential \
    libmagic-dev \
    pandoc poppler-utils \
    dnsutils \
    && rm -rf /var/lib/apt/lists/*

# 设置 Python 别名
RUN ln -s /usr/bin/python3 /usr/bin/python

# 安装 uv (极速 Python 包管理器) 和 ruff (极速 Linter)
RUN curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR="/usr/local/bin" sh

WORKDIR /app

# Copy compiled node_modules from deps stage
COPY --from=deps /app/node_modules ./node_modules

# Copy source & runtime files
COPY package.json ./
COPY src ./src
COPY system-prompts ./system-prompts

# Copy built dashboard assets from ui-build stage
COPY --from=ui-build /app/src/dashboard/public ./src/dashboard/public

# Data directory (mount as volume for persistence)
RUN mkdir -p /app/workspace
VOLUME /app/workspace

# Agent working directory (downloads, temp files — survives rebuilds)
RUN mkdir -p /app/agent-data
VOLUME /app/agent-data

ENTRYPOINT ["npx", "tsx", "src/main.ts"]
