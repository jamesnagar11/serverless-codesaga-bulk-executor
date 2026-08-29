FROM oven/bun:1

ARG DATABASE_URL

WORKDIR /usr/src/app

COPY package*.json .

RUN bun install

COPY . .

RUN bunx prisma generate
RUN bun run build

CMD ["bun","run","start"]