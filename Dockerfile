FROM node:22-bookworm

# Prevent interactive prompts
ENV DEBIAN_FRONTEND=noninteractive

# Install dependencies
RUN apt-get update && apt-get install -y \
    ffmpeg \
    python3 \
    python3-pip \
    ca-certificates \
    curl \
    gnupg \
    && rm -rf /var/lib/apt/lists/*

# Install yt-dlp (Always get latest version)
RUN pip3 install -U yt-dlp --break-system-packages

# Set working directory
WORKDIR /app

# Copy package files
COPY package*.json ./

# Install dependencies (install scripts stay enabled: ffmpeg-static and bcrypt need them)
RUN npm ci

# Copy source
COPY . .

# Build app
RUN npm run build

# Start the API (single service; listens on PORT, default 3000)
CMD ["node", "dist/apps/api/main.js"]