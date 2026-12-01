import { Component, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, Router } from '@angular/router';
import { throwError } from 'rxjs';
import { CallService } from '../../services/call/call.service';
import { AuthService } from '../../services/auth/auth.service';

/**
 * Page d'entrée d'un lien d'appel partagé (/rejoindre/:room). L'appel s'ouvre dans
 * l'application, avec les réglages de langue de chaque participant : « Je parle »,
 * « J'écoute en » et « Sous-titres en ». Un lien Jitsi brut n'afficherait pas ces réglages.
 */
@Component({
  selector: 'app-rejoindre-appel',
  standalone: true,
  imports: [CommonModule],
  template: `
    <div class="min-h-[60vh] flex flex-col items-center justify-center gap-4 px-6 text-center">
      <div class="w-16 h-16 bg-blue-100 rounded-full flex items-center justify-center">
        <i class="pi pi-video text-blue-600 text-2xl"></i>
      </div>
      <h1 class="text-xl font-bold text-gray-800">
        {{ callService.active() ? 'Appel en cours' : 'Vous avez quitté l\'appel' }}
      </h1>
      <p class="text-gray-500 text-sm max-w-md">
        {{ callService.active()
            ? 'Choisissez dans la barre d\'appel la langue que vous parlez, celle dans laquelle vous voulez entendre les autres et celle de vos sous-titres.'
            : 'Vous pouvez rejoindre à nouveau la réunion ou retourner à votre espace.' }}
      </p>
      <div *ngIf="!callService.active()" class="flex gap-3">
        <button (click)="rejoindre()" class="px-5 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-medium">
          Rejoindre à nouveau
        </button>
        <button (click)="monEspace()" class="px-5 py-2 border border-gray-300 text-gray-700 hover:bg-gray-100 rounded-lg text-sm font-medium">
          Mon espace
        </button>
      </div>
    </div>
  `
})
export class RejoindreAppel implements OnInit {
  private salle = '';

  constructor(
    private route: ActivatedRoute,
    private router: Router,
    public callService: CallService,
    private authService: AuthService
  ) {}

  ngOnInit(): void {
    this.salle = this.route.snapshot.paramMap.get('room') ?? '';
    if (!this.salle) { this.monEspace(); return; }
    // Après la fin de la navigation : sinon l'appel serait aussitôt réduit (réduction automatique au changement de page).
    setTimeout(() => this.rejoindre());
  }

  rejoindre(): void {
    this.callService.startCall({
      roomName: this.salle,
      title: 'Réunion',
      callType: 'video',
      onInvite: () => throwError(() => new Error('Invitation indisponible depuis un lien partagé'))
    });
  }

  monEspace(): void {
    this.router.navigateByUrl(this.authService.isParticulier() ? '/particulier/dashboard' : '/dashboard-entreprise');
  }
}
