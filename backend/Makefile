.PHONY: infra-up infra-down migrate seed dev test check
infra-up:
	docker compose up -d postgres redis
infra-down:
	docker compose down
migrate:
	npm run db:migrate
seed:
	npm run db:seed
dev:
	npm run dev
test:
	npm test
check:
	npm run check
