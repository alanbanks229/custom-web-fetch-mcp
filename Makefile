# Everyday operations: `make start`, `make stop`, `make status`. Run `make` for the full list.
# Every target is a thin wrapper around scripts/ops.sh, which holds the logic and the safety rules.
OPS := bash "$(dir $(abspath $(lastword $(MAKEFILE_LIST))))scripts/ops.sh"

.DEFAULT_GOAL := help
# Start/stop steps must never run in parallel (e.g. `make -j stop start`).
.NOTPARALLEL:

COMMANDS := help start stop restart status usage logs logs-searxng \
            start-searxng start-mcp start-context7 stop-searxng stop-mcp stop-context7

.PHONY: $(COMMANDS) check-engines

$(COMMANDS):
	@$(OPS) $@

# Uses free-engine quota; asks first. `make check-engines CONFIRM=yes` skips the question.
check-engines:
	@$(OPS) $@ $(if $(filter yes,$(CONFIRM)),--yes)
