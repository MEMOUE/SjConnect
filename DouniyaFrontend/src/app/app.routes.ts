import { Routes } from '@angular/router';
import { Accueil } from './accueil/accueil';
import { RegisterEntrprise } from './auth/register-entrprise/register-entrprise';
import { RegisterIndividu } from './auth/register-individu/register-individu';
import { Login } from './auth/login/login';
import { NewEmployer } from './auth/new-employer/new-employer';
import { AcceptInvitation } from './auth/accept-invitation/accept-invitation';
import { DashboardEntreprise } from './entreprise/dashboard-entreprise/dashboard-entreprise';
import { Equipe } from './entreprise/equipe/equipe';
import { EspaceB2B } from './entreprise/espace-b2-b/espace-b2-b';
import { MarketPace } from './entreprise/market-pace/market-pace';
import { VisioConference } from './entreprise/visio-conference/visio-conference';
import { AnaleticKpi } from './entreprise/analetic-kpi/analetic-kpi';
import { Parametres } from './entreprise/parametres/parametres';
import { Reseau } from './entreprise/reseau/reseau';
import { ProjetB2b } from './entreprise/projet-b2b/projet-b2b';
import { AuthGuard, EntrepriseGuard, EntrepriseEmployeGuard, ParticulierGuard } from './guard/auth-guard';
import { RejoindreAppel } from './shared/rejoindre-appel/rejoindre-appel';
import {Chat} from './entreprise/chat/chat';
import { VerifyEmail } from './auth/verify-email/verify-email';
import { ForgotPassword } from './auth/forgot-password/forgot-password';
import { ResetPassword } from './auth/reset-password/reset-password';
import { PolitiqueConfidentialite } from './politique-confidentialite/politique-confidentialite';
import { DashboardParticulier } from './particulier/dashboard-particulier/dashboard-particulier';
import { MarketplaceParticulier } from './particulier/marketplace-particulier/marketplace-particulier';
import { ParametresParticulier } from './particulier/parametres-particulier/parametres-particulier';

export const routes: Routes = [
  // Routes publiques
  { path: '', component: Accueil },
  { path: 'accueil', redirectTo: '', pathMatch: 'full' },

  // Routes d'authentification
  { path: 'inscription-entreprise', component: RegisterEntrprise },
  { path: 'inscription-individu', component: RegisterIndividu },
  { path: 'connexion', component: Login },
  { path: 'mot-de-passe-oublie', component: ForgotPassword },
  { path: 'reset-password', component: ResetPassword },
  { path: 'accept-invitation', component: AcceptInvitation },
  { path: 'politique-confidentialite', component: PolitiqueConfidentialite },

  // Lien d'appel partagé : ouvre l'appel DANS l'application (réglages de langue propres à chacun).
  // Connexion requise : la traduction et la voix passent par l'API.
  { path: 'rejoindre/:room', component: RejoindreAppel, canActivate: [AuthGuard], data: { hideFooter: true } },

  // Routes entreprise (protégées)
  {
    path: 'entreprise/ajouter-employe',
    component: NewEmployer,
    canActivate: [EntrepriseGuard]
  },
  {
  path: 'verify-email',
  component: VerifyEmail
},
  {
    path: 'dashboard-entreprise',
    component: DashboardEntreprise,
    canActivate: [EntrepriseEmployeGuard]
  },
  {
    path: 'entreprise/equipe',
    component: Equipe,
    canActivate: [EntrepriseGuard]
  },
  {
    path: 'entreprise/chat',
    component: Chat,
    canActivate: [EntrepriseEmployeGuard],
    data: { hideFooter: true }
  },
  {
    path: 'entreprise/espace-b2b',
    component: EspaceB2B,
    canActivate: [EntrepriseEmployeGuard]
  },
  {
    path: 'entreprise/marketplace',
    component: MarketPace,
    canActivate: [EntrepriseEmployeGuard]
  },
  {
    path: 'entreprise/visio',
    component: VisioConference,
    canActivate: [EntrepriseEmployeGuard]
  },
  {
    path: 'entreprise/analytics',
    component: AnaleticKpi,
    canActivate: [EntrepriseEmployeGuard]
  },
  {
    path: 'entreprise/parametres',
    component: Parametres,
    canActivate: [EntrepriseEmployeGuard]
  },
  {
    path: 'entreprise/reseau',
    component: Reseau,
    canActivate: [EntrepriseEmployeGuard]
  },
  {
    path: 'entreprise/projet',
    component: ProjetB2b,
    canActivate: [EntrepriseEmployeGuard]
  },
  {
    path: 'accept-invitation',
    component: AcceptInvitation,
  },

  // Routes particulier (protégées)
  {
    path: 'particulier/dashboard',
    component: DashboardParticulier,
    canActivate: [ParticulierGuard]
  },
  {
    path: 'particulier/marketplace',
    component: MarketplaceParticulier,
    canActivate: [ParticulierGuard]
  },
  {
    path: 'particulier/chat',
    component: Chat,
    canActivate: [ParticulierGuard],
    data: { hideFooter: true }
  },
  {
    path: 'particulier/visio',
    component: VisioConference,
    canActivate: [ParticulierGuard]
  },
  {
    path: 'particulier/espace-partage',
    component: EspaceB2B,
    canActivate: [ParticulierGuard]
  },
  {
    path: 'particulier/projet',
    component: ProjetB2b,
    canActivate: [ParticulierGuard]
  },
  {
    path: 'particulier/parametres',
    component: ParametresParticulier,
    canActivate: [ParticulierGuard]
  },

  // Route par défaut
  { path: '**', redirectTo: '' }
];
