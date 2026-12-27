import { relations } from 'drizzle-orm';
import { projects } from './projects';
import { services } from './services';
import { deployments } from './deployments';
import { deploymentLogs } from './deployment-logs';
import { envVariables } from './env-variables';
import { domains } from './domains';
import { servers } from './servers';
import { sshKeys } from './ssh-keys';
import { clients } from './clients';
import { jobs } from './jobs';
import { backupRuns } from './backup-runs';

export const projectsRelations = relations(projects, ({ many, one }) => ({
  deployments: many(deployments),
  envVariables: many(envVariables),
  domains: many(domains),
  jobs: many(jobs),
  services: many(services),
  server: one(servers, {
    fields: [projects.serverId],
    references: [servers.id],
  }),
  client: one(clients, {
    fields: [projects.clientId],
    references: [clients.id],
  }),
}));

export const servicesRelations = relations(services, ({ one, many }) => ({
  project: one(projects, {
    fields: [services.projectId],
    references: [projects.id],
  }),
  server: one(servers, {
    fields: [services.serverId],
    references: [servers.id],
  }),
  envVariables: many(envVariables),
}));

export const deploymentsRelations = relations(deployments, ({ one, many }) => ({
  project: one(projects, {
    fields: [deployments.projectId],
    references: [projects.id],
  }),
  logs: many(deploymentLogs),
}));

export const deploymentLogsRelations = relations(deploymentLogs, ({ one }) => ({
  deployment: one(deployments, {
    fields: [deploymentLogs.deploymentId],
    references: [deployments.id],
  }),
}));

export const envVariablesRelations = relations(envVariables, ({ one }) => ({
  project: one(projects, {
    fields: [envVariables.projectId],
    references: [projects.id],
  }),
  service: one(services, {
    fields: [envVariables.serviceId],
    references: [services.id],
  }),
}));

export const domainsRelations = relations(domains, ({ one }) => ({
  project: one(projects, {
    fields: [domains.projectId],
    references: [projects.id],
  }),
}));

export const serversRelations = relations(servers, ({ many, one }) => ({
  projects: many(projects),
  services: many(services),
  jobs: many(jobs),
  sshKey: one(sshKeys, {
    fields: [servers.sshKeyId],
    references: [sshKeys.id],
  }),
}));

export const sshKeysRelations = relations(sshKeys, ({ many }) => ({
  servers: many(servers),
}));

export const clientsRelations = relations(clients, ({ many }) => ({
  projects: many(projects),
}));

export const jobsRelations = relations(jobs, ({ one }) => ({
  project: one(projects, {
    fields: [jobs.projectId],
    references: [projects.id],
  }),
  server: one(servers, {
    fields: [jobs.serverId],
    references: [servers.id],
  }),
}));

export const backupRunsRelations = relations(backupRuns, ({ one }) => ({
  project: one(projects, {
    fields: [backupRuns.projectId],
    references: [projects.id],
  }),
  server: one(servers, {
    fields: [backupRuns.serverId],
    references: [servers.id],
  }),
}));
