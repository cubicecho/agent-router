# 0007 — Each package declares the admin roles its own fields need, and the host unions them

Status: Accepted · Date: 2026-11-25 · Decided by: the owner

## Context

A run may reach back into the host's admin server, with the roles its workspace's entry for that server grants, to
read or change agents and runs. With several packages behind one admin server, one package can't know the others'
roles.

## Decision

This package owns `agents:read`, `agents:manage` and `runs:read` (`server/core/admin-roles.ts`), and exports
`ADMIN_ROLES`, `FIELD_GRANTS` and the ability helpers for the host's admin server to union with the other packages'. A
run's caller carries every package's roles as strings, and code here checks only its own.

## Turned down

| Option | Why not |
| --- | --- |
| One role list kept by the host | every new field here would need a host change |

## Consequences

A run reaches only the fields `FIELD_GRANTS` lists for its roles, and another package's role grants it nothing here.
