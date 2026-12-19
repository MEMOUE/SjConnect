import { ElementRef, Injectable, signal } from '@angular/core';
import { Observable, firstValueFrom } from 'rxjs';
import { MessageService } from 'primeng/api';
import { AuthService } from '../auth/auth.service';
import { TranslationService } from '../translation/translation.service';
import { TtsService } from '../tts/tts.service';
import { environment } from '../../../environments/environment';

declare var JitsiMeetExternalAPI: any;

export interface StartCallOptions {
  /** Nom de salle Jitsi déjà pleinement qualifié (ex: "DouniyaConnect-xxx"). */
  roomName: string;
  title: string;
  callType: 'audio' | 'video';
  /** Envoie une invitation par email ; dépend du contexte d'origine (chat ou réunion planifiée). */
  onInvite: (email: string) => Observable<unknown>;
  /** Appelé une fois la connexion Jitsi établie (ex: notifier une conversation). */
  onJoined?: () => void;
  /** Appelé à la fin de l'appel (ex: marquer une réunion comme terminée). */
  onEnded?: () => void;
}

/**
 * Langues parlées / de sous-titres proposées pendant un appel.
 * - bcp47 : code envoyé au transcriber (reconnaissance vocale Google Cloud), doit
 *   exister dans transcriber-langs.json de Jitsi.
 * - code : langue de traduction, doit matcher LT_LOAD_ONLY du service LibreTranslate (docker-compose.yml).
 */
export const LANGUES_APPEL = [
  { code: 'fr', label: 'Français', bcp47: 'fr-FR' },
  { code: 'en', label: 'English', bcp47: 'en-US' },
  { code: 'ar', label: 'العربية', bcp47: 'ar-SA' },
  { code: 'es', label: 'Español', bcp47: 'es-ES' },
  { code: 'de', label: 'Deutsch', bcp47: 'de-DE' },
  { code: 'it', label: 'Italiano', bcp47: 'it-IT' },
  { code: 'tr', label: 'Türkçe', bcp47: 'tr-TR' },
];

interface PhrasePreparee {
  codeLangue: string;
  segments: { texte: string; url: string | null }[];
}

export interface SousTitre {
  id: string;
  nom: string;
  texte: string;
}

const CLE_LANGUE_PARLEE = 'sjc.call.langueParlee';
const CLE_LANGUE_SOUS_TITRES = 'sjc.call.langueSousTitres';
const DUREE_AFFICHAGE_SOUS_TITRE_MS = 8000;
const MAX_SOUS_TITRES = 3;
const CLE_LANGUE_ECOUTE = 'sjc.call.langueEcoute';
const MAX_PHRASES_LUES_EN_ATTENTE = 8;
/** Une proposition plus courte est gardée pour être lue avec la suite (évite des bribes mal traduites). */
const MIN_CARACTERES_PROPOSITION = 20;
const MAX_CARACTERES_SANS_PONCTUATION = 90;
/** Limite du backend /api/tts : au-delà, le texte est découpé par phrases. */
const MAX_CARACTERES_VOIX = 450;
/** Une phrase dont la lecture dépasse ce délai est abandonnée pour ne pas bloquer la file. */
const DELAI_MAX_LECTURE_MS = 30000;
const DELAI_VEILLE_TRANSCRIPTION_MS = 25000;
/** Reconnexions automatiques consécutives après une coupure réseau, avant de rendre la main à l'utilisateur. */
const MAX_TENTATIVES_RECONNEXION = 5;
/** WAV silencieux : sert à débloquer la lecture audio au clic de l'utilisateur. */
const SILENCE_WAV = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';
const DELAI_TRADUCTION_PROVISOIRE_MS = 700;

/** Découpe un texte en morceaux d'au plus `max` caractères, de préférence à la fin des phrases. */
function decouperPourVoix(texte: string, max = MAX_CARACTERES_VOIX): string[] {
  // Sans lookbehind (non pris en charge par les anciens Safari, il casserait tout le script).
  const phrases = (texte.match(/[^.!?…؟。]+[.!?…؟。]*\s*/g) ?? [texte]).filter(p => p.trim());
  const morceaux: string[] = [];
  let courant = '';
  const pousser = (t: string) => { if (t.trim()) morceaux.push(t.trim()); };
  for (const phrase of phrases) {
    if (phrase.length > max) {
      pousser(courant); courant = '';
      let reste = phrase;
      while (reste.length > max) {
        let coupe = reste.lastIndexOf(' ', max);
        if (coupe < max / 2) coupe = max;
        pousser(reste.slice(0, coupe));
        reste = reste.slice(coupe);
      }
      courant = reste;
    } else if ((courant + ' ' + phrase).trim().length > max) {
      pousser(courant); courant = phrase;
    } else {
      courant = (courant + ' ' + phrase).trim();
    }
  }
  pousser(courant);
  return morceaux;
}

function lireLangue(cle: string): string | null {
  try { return localStorage.getItem(cle); } catch { return null; }
}

function ecrireLangue(cle: string, code: string): void {
  try { localStorage.setItem(cle, code); } catch { /* stockage indisponible */ }
}

/** Langue du navigateur si elle est proposée, sinon le français. */
function langueParDefaut(): string {
  const primaire = (navigator.language || 'fr').split('-')[0].toLowerCase();
  return LANGUES_APPEL.some(l => l.code === primaire) ? primaire : 'fr';
}

function langueValide(code: string | null): string | null {
  return code && LANGUES_APPEL.some(l => l.code === code) ? code : null;
}

/**
 * Appel Jitsi global, monté en dehors du router-outlet (voir CallOverlay et
 * app.html) : survit à la navigation entre pages au lieu d'être détruit avec
 * le composant Chat/VisioConference qui l'a démarré.
 */
@Injectable({ providedIn: 'root' })
export class CallService {
  active = signal(false);
  minimized = signal(false);
  title = signal('');
  callType = signal<'audio' | 'video'>('video');
  participantsCount = signal(0);
  microActif = signal(true);
  cameraActive = signal(true);
  partageEcran = signal(false);
  jitsiPret = signal(false);
  jitsiErreur = signal<string | null>(null);

  readonly languesAppel = LANGUES_APPEL;
  sousTitresActifs = signal(false);
  /** Langue que parle ce participant : détermine la reconnaissance vocale de sa voix. */
  langueParlee = signal(langueValide(lireLangue(CLE_LANGUE_PARLEE)) ?? langueParDefaut());
  /** Langue dans laquelle ce participant lit les sous-titres, quelle que soit la langue de l'orateur. */
  langueSousTitres = signal(langueValide(lireLangue(CLE_LANGUE_SOUS_TITRES)) ?? this.langueParlee());
  /** Langue dans laquelle ce participant ENTEND les autres (voix de synthèse), indépendante des sous-titres. */
  langueEcoute = signal(langueValide(lireLangue(CLE_LANGUE_ECOUTE)) ?? this.langueParlee());
  sousTitres = signal<SousTitre[]>([]);
  transcriptionEnCours = signal(false);
  /** Lecture à voix haute des sous-titres traduits (Google Text-to-Speech, voix du navigateur en secours). */
  readonly lectureVocaleDisponible = typeof Audio !== 'undefined';
  lectureVocaleActive = signal(false);
  private lecteur = typeof Audio !== 'undefined' ? new Audio() : (null as unknown as HTMLAudioElement);
  /** File d'écoute dans l'ordre d'arrivée des phrases : chaque entrée se prépare (traduction + voix) en parallèle. */
  private fileLecture: { prete: Promise<PhrasePreparee | null> }[] = [];
  /** Phrases déjà prises en charge (évite une double lecture si le transcriber renvoie la même). */
  private phrasesVues = new Set<string>();
  /** Nombre de caractères déjà lus pour chaque phrase en cours (lecture au fil de la phrase). */
  private dejaLu = new Map<string, number>();
  private veilleTranscription: any = null;
  private lectureEnCours = false;
  /** Incrémenté à chaque arrêt : invalide les lectures/synthèses en vol. */
  private generationLecture = 0;
  /** Un seul message d'échec de la voix par appel, pour ne pas répéter la même alerte à chaque phrase. */
  private echecVoixSignale = false;
  /** Dernière étape de l'écoute traduite, affichée sous les réglages : montre où la chaîne s'arrête. */
  etatVoix = signal('');
  /** Identifiant Jitsi du participant local : on ne relit pas sa propre voix. */
  private idLocal: string | null = null;
  private sousTitresTimers = new Map<string, any>();
  /** Horodatage de la dernière traduction provisoire lancée, par phrase (messageID). */
  private dernierePartielle = new Map<string, number>();
  /** Numéro de la dernière requête de traduction par phrase : ignore les réponses obsolètes. */
  private versionsSousTitres = new Map<string, number>();

  showInvitePanel = signal(false);
  inviteEmail = '';
  isInviting = signal(false);
  lienCopie = signal(false);

  private assistants = new Set<string>();
  private roomName = '';
  private jitsiApi: any = null;
  private jitsiLoaded = false;
  private jitsiScriptAttentAttempts = 0;
  private jitsiScriptLoadAttempts = 0;
  private jitsiJoinTimeoutId: any = null;
  private containerEl: HTMLDivElement | null = null;
  /** Évite de rappeler onJoined lors d'une reconnexion (changement de langue parlée, Réessayer). */
  private dejaRejoint = false;
  /** Reconnexion automatique après une coupure réseau : tentatives consécutives et minuteur. */
  private tentativesReconnexion = 0;
  private minuteurReconnexion: any = null;
  private enReconnexion = false;
  /** Dernier état choisi du micro/caméra : conservé pour rejoindre sans changer ce que les autres entendent/voient. */
  private micCoupeDernier = false;
  private cameraCoupeeDernier = false;

  private onInviteFn: ((email: string) => Observable<unknown>) | null = null;
  private onJoinedFn?: () => void;
  private onEndedFn?: () => void;

  constructor(
    private authService: AuthService,
    private messageService: MessageService,
    private translationService: TranslationService,
    private ttsService: TtsService
  ) {
    this.chargerJitsiScript();
  }

  /** Appelé par CallOverlay quand le conteneur #jitsiContainer apparaît/disparaît du DOM. */
  registerContainer(el: HTMLDivElement | null): void {
    this.containerEl = el;
    if (el && this.active() && !this.jitsiApi) {
      this.initialiserJitsi();
    }
  }

  startCall(options: StartCallOptions): void {
    // Un appel réduit tourne déjà en arrière-plan : on le rouvre plutôt que
    // d'en démarrer un second par-dessus.
    if (this.active()) {
      this.minimized.set(false);
      return;
    }

    this.roomName = options.roomName;
    this.title.set(options.title);
    this.callType.set(options.callType);
    this.onInviteFn = options.onInvite;
    this.onJoinedFn = options.onJoined;
    this.onEndedFn = options.onEnded;

    this.active.set(true);
    this.dejaRejoint = false;
    this.minimized.set(false);
    this.jitsiPret.set(false);
    this.jitsiErreur.set(null);
    this.jitsiScriptAttentAttempts = 0;
    this.microActif.set(true);
    this.cameraActive.set(options.callType === 'video');
    this.micCoupeDernier = false;
    this.cameraCoupeeDernier = options.callType !== 'video';
    this.arreterReconnexion();
    this.partageEcran.set(false);
    this.sousTitresActifs.set(false);
    this.viderSousTitres();
    // La lecture vocale se réactive à chaque appel, par un clic (autorisation audio du navigateur).
    this.lectureVocaleActive.set(false);
    this.arreterLecture();
    this.echecVoixSignale = false;
    this.phrasesVues.clear();
    this.dejaLu.clear();
    this.transcriptionEnCours.set(false);
    this.participantsCount.set(1);
    this.showInvitePanel.set(false);
    this.inviteEmail = '';

    setTimeout(() => this.initialiserJitsi(), 300);
  }

  reessayer(): void {
    if (!this.active()) return;
    this.arreterReconnexion();
    this.jitsiErreur.set(null);
    this.jitsiScriptAttentAttempts = 0;
    if (!this.jitsiLoaded) {
      this.jitsiScriptLoadAttempts = 0;
      this.chargerJitsiScript();
    }
    this.initialiserJitsi();
  }

  private initialiserJitsi(): void {
    if (!this.jitsiLoaded || !this.containerEl) {
      this.jitsiScriptAttentAttempts++;
      if (this.jitsiScriptAttentAttempts > 30) {
        this.jitsiErreur.set('Impossible de charger le module d\'appel. Vérifiez votre connexion internet et réessayez.');
        return;
      }
      setTimeout(() => this.initialiserJitsi(), 500);
      return;
    }
    this.detruireJitsiApi();
    this.assistants.clear();
    this.jitsiErreur.set(null);

    if (this.jitsiJoinTimeoutId) clearTimeout(this.jitsiJoinTimeoutId);
    this.jitsiJoinTimeoutId = setTimeout(() => {
      if (!this.jitsiPret()) {
        if (this.enReconnexion) {
          // Reconnexion automatique sans résultat : nouvelle tentative (puis message si on abandonne).
          this.planifierReconnexion();
          return;
        }
        this.jitsiErreur.set('La connexion à l\'appel prend trop de temps. Vérifiez votre réseau ou réessayez.');
      }
    }, 20000);

    const currentUser = this.authService.getCurrentUserValue();
    const displayName = currentUser?.nomEntreprise
      || (currentUser?.prenom && currentUser?.nom ? `${currentUser.prenom} ${currentUser.nom}` : currentUser?.username)
      || 'Utilisateur';

    const toolbarButtons = [
      'microphone', 'camera', 'participants-pane',
      'chat', 'tileview', 'select-background', 'closedcaptions', 'hangup'
    ];
    if (this.isScreenShareSupported()) toolbarButtons.splice(2, 0, 'desktop');

    const options = {
      roomName: this.roomName,
      width: '100%',
      height: '100%',
      parentNode: this.containerEl,
      lang: 'fr',
      userInfo: {
        displayName,
        email: currentUser?.email ?? ''
      },
      configOverwrite: {
        // Valeurs mémorisées : à la reconnexion, on retrouve l'état micro/caméra d'avant la coupure.
        startWithAudioMuted: this.micCoupeDernier,
        startWithVideoMuted: this.cameraCoupeeDernier,
        disableDeepLinking: true,
        enableWelcomePage: false,
        prejoinPageEnabled: false,
        prejoinConfig: { enabled: false },
        toolbarButtons,
        transcription: {
          enabled: true,
          translationEnabled: true,
          // Doit matcher LT_LOAD_ONLY du service LibreTranslate (docker-compose.yml)
          translationLanguages: ['en', 'fr', 'ar', 'it', 'es', 'de', 'tr'],
          translationLanguagesHead: ['fr', 'en'],
          // La langue parlée choisie par le participant (et non celle de
          // l'interface) sert à la reconnaissance vocale Google Cloud de sa voix.
          useAppLanguage: false,
          preferredLanguage: this.bcp47LangueParlee()
        }
      },
      interfaceConfigOverwrite: {
        SHOW_JITSI_WATERMARK: true,
        SHOW_WATERMARK_FOR_GUESTS: true,
        DEFAULT_LOGO_URL: 'images/logo-douniya.png',
        JITSI_WATERMARK_LINK: 'https://duniyaconnect.com',
        SHOW_BRAND_WATERMARK: false,
        SHOW_POWERED_BY: false,
        APP_NAME: 'DouniyaConnect',
        DEFAULT_BACKGROUND: '#0f2855',
        TOOLBAR_ALWAYS_VISIBLE: false,
        MOBILE_APP_PROMO: false
      }
    };

    try {
      this.jitsiApi = new JitsiMeetExternalAPI(environment.jitsiDomain, options);

      this.jitsiApi.addEventListener('videoConferenceJoined', (e: any) => {
        this.idLocal = e?.id ?? null;
        const dejaConnecte = this.dejaRejoint;
        this.dejaRejoint = true;
        this.jitsiPret.set(true);
        this.jitsiErreur.set(null);
        this.majParticipants();
        this.arreterReconnexion();
        this.demarrerVeilleTranscription();
        // L'état réel du micro/caméra (micro refusé par le navigateur, coupé à l'entrée…) :
        // sans ça, le bouton affichait « Micro » actif alors que les autres ne vous entendaient pas.
        Promise.all([this.jitsiApi.isAudioMuted(), this.jitsiApi.isVideoMuted()])
          .then(([micCoupe, cameraCoupee]: boolean[]) => {
            this.microActif.set(!micCoupe);
            this.cameraActive.set(!cameraCoupee);
          })
          .catch(() => { /* état conservé */ });
        if (this.jitsiJoinTimeoutId) { clearTimeout(this.jitsiJoinTimeoutId); this.jitsiJoinTimeoutId = null; }
        if (!dejaConnecte) this.onJoinedFn?.();
        // Reconnexion après un changement de langue parlée : on redemande le transcriber.
        if (this.transcriptionVoulue()) this.appliquerSousTitres();
      });
      // L'assistant de transcription (Jigasi) rejoint l'appel comme un participant : on ne le compte pas.
      this.jitsiApi.addEventListener('participantJoined', (e: any) => {
        if (this.estAssistantTranscription(e?.displayName) && e?.id) this.assistants.add(e.id);
        this.majParticipants();
      });
      this.jitsiApi.addEventListener('participantLeft', (e: any) => {
        if (e?.id) this.assistants.delete(e.id);
        this.majParticipants();
      });
      this.jitsiApi.addEventListener('audioMuteStatusChanged', (e: any) => {
        this.microActif.set(!e.muted);
        this.micCoupeDernier = !!e.muted;
      });
      this.jitsiApi.addEventListener('videoMuteStatusChanged', (e: any) => {
        this.cameraActive.set(!e.muted);
        this.cameraCoupeeDernier = !!e.muted;
      });
      this.jitsiApi.addEventListener('screenSharingStatusChanged', (e: any) => this.partageEcran.set(e.on));
      this.jitsiApi.addEventListener('transcribingStatusChanged', (e: any) => this.transcriptionEnCours.set(!!e.on));
      this.jitsiApi.addEventListener('transcriptionChunkReceived', (e: any) => this.recevoirTranscription(e?.data ?? e));
      this.jitsiApi.addEventListener('readyToClose', () => this.endCall());
      this.jitsiApi.addEventListener('connectionFailed', () => {
        this.jitsiErreur.set('La connexion à l\'appel a échoué. Réessayez.');
      });
      this.jitsiApi.addEventListener('errorOccurred', (e: any) => {
        if (e?.error?.name === 'conference.iceFailed') {
          this.signalerConnexionPerdue();
          this.planifierReconnexion();
          return;
        }
        this.jitsiErreur.set('Une erreur est survenue lors de la connexion à l\'appel.');
      });
      this.jitsiApi.addEventListener('videoConferenceLeft', () => {
        if (!this.jitsiPret()) {
          if (!this.enReconnexion) this.jitsiErreur.set('La connexion à l\'appel a été interrompue.');
          return;
        }
        // Coupure (ou raccrochage depuis Jitsi : « readyToClose » arrive aussitôt et annule la reconnexion).
        this.signalerConnexionPerdue();
        this.planifierReconnexion();
      });
    } catch {
      this.jitsiErreur.set('Erreur lors du lancement de l\'appel');
      this.messageService.add({ severity: 'error', summary: 'Erreur', detail: 'Impossible de démarrer l\'appel' });
    }
  }

  /**
   * Tant que la transcription est voulue (sous-titres ou écoute traduite), on la redemande si
   * l'assistant n'est plus là (redémarrage du transcriber, reconnexion de l'appel…).
   * Redemander alors qu'elle tourne déjà est sans effet.
   */
  private demarrerVeilleTranscription(): void {
    if (this.veilleTranscription) clearInterval(this.veilleTranscription);
    this.veilleTranscription = setInterval(() => {
      if (this.jitsiApi && this.transcriptionVoulue() && !this.transcriptionEnCours()) this.appliquerSousTitres();
    }, DELAI_VEILLE_TRANSCRIPTION_MS);
  }

  private detruireJitsiApi(): void {
    if (this.veilleTranscription) { clearInterval(this.veilleTranscription); this.veilleTranscription = null; }
    if (this.jitsiJoinTimeoutId) { clearTimeout(this.jitsiJoinTimeoutId); this.jitsiJoinTimeoutId = null; }
    if (this.jitsiApi) {
      try { this.jitsiApi.dispose(); } catch { /* ignore */ }
      this.jitsiApi = null;
    }
    this.jitsiPret.set(false);
  }

  endCall(): void {
    if (!this.active()) return;
    this.arreterReconnexion();
    this.detruireJitsiApi();
    this.viderSousTitres();
    this.lectureVocaleActive.set(false);
    this.arreterLecture();
    const onEnded = this.onEndedFn;
    this.active.set(false);
    this.minimized.set(false);
    this.showInvitePanel.set(false);
    this.onInviteFn = null;
    this.onJoinedFn = undefined;
    this.onEndedFn = undefined;
    onEnded?.();
  }

  toggleMinimize(): void {
    this.minimized.update(v => !v);
  }

  /** Réduit automatiquement l'appel (navigation vers une autre page) sans jamais le fermer. */
  minimizeForNavigation(): void {
    if (this.active() && !this.minimized()) {
      this.minimized.set(true);
    }
  }

  toggleMicro(): void { if (this.jitsiApi) this.jitsiApi.executeCommand('toggleAudio'); }
  toggleCamera(): void { if (this.jitsiApi) this.jitsiApi.executeCommand('toggleVideo'); }
  togglePartageEcran(): void {
    if (!this.isScreenShareSupported()) {
      this.messageService.add({
        severity: 'info',
        summary: 'Partage d\'écran indisponible',
        detail: 'Safari sur iPhone/iPad ne permet pas le partage d\'écran depuis un navigateur (limitation d\'Apple, pas de l\'application). Utilisez un ordinateur ou un appareil Android pour partager votre écran.',
        life: 6000
      });
      return;
    }
    if (this.jitsiApi) this.jitsiApi.executeCommand('toggleShareScreen');
  }

  /** Affiche/masque les sous-titres. La transcription tourne tant que les sous-titres OU la lecture vocale sont actifs. */
  toggleSousTitres(): void {
    if (!this.jitsiApi) return;
    this.sousTitresActifs.update(v => !v);
    if (!this.sousTitresActifs()) this.viderSousTitres();
    this.appliquerSousTitres();
  }

  changerLangueSousTitres(code: string): void {
    this.langueSousTitres.set(code);
    ecrireLangue(CLE_LANGUE_SOUS_TITRES, code);
    this.viderSousTitres();
    // Choisir une langue ne démarre pas la transcription : sinon l'assistant de
    // transcription (Jigasi) serait invité dans l'appel à chaque changement de langue.
    // Le bouton « Sous-titres » reste le seul déclencheur.
  }

  /** Langue dans laquelle on veut ENTENDRE les autres participants (modifiable à tout moment, sans reconnexion). */
  changerLangueEcoute(code: string): void {
    this.langueEcoute.set(code);
    ecrireLangue(CLE_LANGUE_ECOUTE, code);
    this.arreterLecture();
    this.debloquerAudio();
  }

  /**
   * La langue parlée est lue par Jitsi à l'entrée dans la conférence : la
   * changer en cours d'appel impose une reconnexion rapide.
   */
  changerLangueParlee(code: string): void {
    if (code === this.langueParlee()) return;
    this.langueParlee.set(code);
    ecrireLangue(CLE_LANGUE_PARLEE, code);
    if (this.active() && this.jitsiApi) {
      this.jitsiScriptAttentAttempts = 0;
      this.initialiserJitsi();
    }
  }

  /** Nombre de vraies personnes dans l'appel (l'assistant de transcription n'est pas compté). */
  private majParticipants(): void {
    const total = Number(this.jitsiApi?.getNumberOfParticipants?.() ?? 1) || 1;
    this.participantsCount.set(Math.max(1, total - this.assistants.size));
  }

  /**
   * Connexion audio/vidéo perdue (réseau) : Jitsi se reconnecte seul, mais pendant ce temps
   * les autres ne vous entendent plus. On l'affiche clairement au lieu de laisser croire que
   * le micro fonctionne ; « videoConferenceJoined » efface le message à la reconnexion.
   */
  /**
   * Reconnexion automatique après une coupure : on recrée l'appel nous-mêmes au bout de quelques
   * secondes (avec attente croissante) au lieu d'attendre le compte à rebours de Jitsi, qui peut
   * durer près d'une minute. Après MAX_TENTATIVES_RECONNEXION échecs, on rend la main à l'utilisateur.
   */
  private planifierReconnexion(): void {
    if (!this.active() || this.minuteurReconnexion) return;
    if (this.tentativesReconnexion >= MAX_TENTATIVES_RECONNEXION) {
      this.enReconnexion = false;
      this.jitsiErreur.set('Impossible de se reconnecter à l\'appel. Vérifiez votre réseau puis cliquez sur Réessayer.');
      return;
    }
    const delai = Math.min(3000 * 2 ** this.tentativesReconnexion, 20000);
    this.tentativesReconnexion++;
    this.enReconnexion = true;
    this.minuteurReconnexion = setTimeout(() => {
      this.minuteurReconnexion = null;
      if (!this.active()) return;
      this.jitsiScriptAttentAttempts = 0;
      this.initialiserJitsi();
    }, delai);
  }

  private arreterReconnexion(): void {
    if (this.minuteurReconnexion) { clearTimeout(this.minuteurReconnexion); this.minuteurReconnexion = null; }
    this.tentativesReconnexion = 0;
    this.enReconnexion = false;
  }

  private signalerConnexionPerdue(): void {
    this.jitsiPret.set(false);
    this.microActif.set(false);
    this.jitsiErreur.set('Connexion perdue : les autres participants ne vous entendent plus. Reconnexion automatique en cours… Si elle échoue, vérifiez votre réseau puis cliquez sur Réessayer.');
  }

  private estAssistantTranscription(nom?: string): boolean {
    return /transcriber|jigasi/i.test(nom ?? '');
  }

  private bcp47LangueParlee(): string {
    return LANGUES_APPEL.find(l => l.code === this.langueParlee())?.bcp47 ?? 'fr-FR';
  }

  /**
   * Demande (ou arrête) le transcriber sans l'affichage natif de Jitsi : les
   * sous-titres sont rendus par CallOverlay, traduits dans la langue de chacun.
   */
  /** Le transcriber n'est nécessaire que si on affiche des sous-titres ou si on écoute la traduction vocale. */
  private transcriptionVoulue(): boolean {
    return this.sousTitresActifs() || this.lectureVocaleActive();
  }

  private appliquerSousTitres(): void {
    if (!this.jitsiApi) return;
    this.jitsiApi.executeCommand('setSubtitles', this.transcriptionVoulue(), false, null);
  }

  /**
   * Chaque fragment de transcription arrive dans la langue de l'orateur. Les
   * fragments intermédiaires ne sont affichés que s'ils sont déjà dans la langue
   * du lecteur ; les phrases finales sont traduites via LibreTranslate.
   */
  private recevoirTranscription(chunk: any): void {
    if (!this.transcriptionVoulue() || !chunk?.messageID) return;
    const estFinal = chunk.final !== undefined;
    const texte: string = (estFinal ? chunk.final : `${chunk.stable ?? ''}${chunk.unstable ?? ''}`).trim();
    if (!texte && !estFinal) return;
    if (!texte) { this.dejaLu.delete(String(chunk.messageID)); return; }

    const id = String(chunk.messageID);
    const nom = chunk.participant?.name || 'Participant';
    const estMoi = !!chunk.participant?.id && chunk.participant.id === this.idLocal;
    const source = String(chunk.language ?? '').split(/[-_]/)[0].toLowerCase();

    // Écoute vocale : seules les phrases finales des AUTRES sont traduites puis lues, dans la
    // langue d'écoute choisie par ce participant, quelle que soit la langue de l'orateur.
    // Pour limiter l'attente, on n'attend pas la fin de la phrase : dès qu'une proposition
    // (jusqu'à une virgule, un point…) est stabilisée par la reconnaissance, elle est lue.
    if (!estMoi && this.lectureVocaleActive()) {
      const deja = this.dejaLu.get(id) ?? 0;
      const base = estFinal ? texte : String(chunk.stable ?? '').trim();
      const reste = base.slice(deja);
      let coupe = 0;
      if (estFinal) {
        coupe = reste.length;
      } else {
        const m = [...reste.matchAll(/[.!?…;:,،؟。]\s|[.!?…;:,،؟。]$/g)].pop();
        if (m && m.index! + 1 >= MIN_CARACTERES_PROPOSITION) coupe = m.index! + 1;
        else if (reste.length > MAX_CARACTERES_SANS_PONCTUATION) coupe = Math.max(reste.lastIndexOf(' '), 0);
      }
      const morceau = reste.slice(0, coupe).trim();
      if (estFinal) this.dejaLu.delete(id); else if (coupe) this.dejaLu.set(id, deja + coupe);
      if (morceau && !(estFinal && this.phrasesVues.has(id))) {
        if (estFinal) {
          this.phrasesVues.add(id);
          if (this.phrasesVues.size > 200) this.phrasesVues.delete(this.phrasesVues.values().next().value as string);
        }
        this.mettreEnFileLecture(morceau, nom);
      }
    }

    if (!this.sousTitresActifs()) return;
    const cible = this.langueSousTitres();

    if (source === cible) {
      this.afficherSousTitre({ id, nom, texte }, estFinal);
      return;
    }

    // Traduction au fil de l'eau : sans elle, le lecteur attendait la phrase
    // finale de Google (plusieurs secondes). Les fragments provisoires sont
    // traduits au plus toutes les DELAI_TRADUCTION_PROVISOIRE_MS par phrase.
    const maintenant = Date.now();
    if (!estFinal) {
      if (maintenant - (this.dernierePartielle.get(id) ?? 0) < DELAI_TRADUCTION_PROVISOIRE_MS) return;
      this.dernierePartielle.set(id, maintenant);
    } else {
      this.dernierePartielle.delete(id);
    }

    const version = (this.versionsSousTitres.get(id) ?? 0) + 1;
    this.versionsSousTitres.set(id, version);
    this.translationService.translate(texte, cible).subscribe(traduit => {
      // Le lecteur a pu changer de langue ou couper les sous-titres entre-temps,
      // ou une réponse plus récente (ou la version finale) est déjà arrivée.
      if (!this.sousTitresActifs() || this.langueSousTitres() !== cible) return;
      if (this.versionsSousTitres.get(id) !== version) return;
      if (estFinal) this.versionsSousTitres.delete(id);
      this.afficherSousTitre({ id, nom, texte: traduit }, estFinal);
    });
  }

  /** Active/désactive l'écoute traduite : démarre ou arrête la transcription au besoin. */
  toggleLectureVocale(): void {
    if (!this.lectureVocaleDisponible || !this.jitsiApi) return;
    const actif = !this.lectureVocaleActive();
    this.lectureVocaleActive.set(actif);
    if (actif) this.debloquerAudio(); else this.arreterLecture();
    this.etatVoix.set(actif ? 'En attente qu\'un autre participant parle…' : '');
    this.appliquerSousTitres();
  }

  /**
   * Les navigateurs (surtout iOS) n'autorisent la lecture audio qu'après un geste de
   * l'utilisateur : on « débloque » le lecteur réutilisé ensuite pour chaque phrase.
   * Appelé depuis un clic (la préférence mémorisée ne suffit pas après un rechargement).
   */
  private debloquerAudio(): void {
    if (!this.lectureVocaleActive() || !this.lecteur) return;
    this.lecteur.src = SILENCE_WAV;
    this.lecteur.play().catch(() => { /* débloquage best-effort */ });
    if (typeof speechSynthesis !== 'undefined') speechSynthesis.speak(new SpeechSynthesisUtterance(''));
  }

  /**
   * Ajoute une phrase à la file d'écoute. La traduction et la synthèse démarrent tout de suite
   * (en parallèle des phrases précédentes) mais la lecture respecte l'ordre d'arrivée, même si
   * deux orateurs se suivent de près. En cas de retard, les phrases les plus anciennes sautent.
   */
  private mettreEnFileLecture(texte: string, nom: string): void {
    const langueVoix = this.langueEcoute();
    while (this.fileLecture.length >= MAX_PHRASES_LUES_EN_ATTENTE) this.fileLecture.shift();
    this.etatVoix.set(`Phrase reçue de ${nom}, traduction…`);
    this.fileLecture.push({ prete: this.preparerPhrase(texte, nom, langueVoix) });
    this.lireSuivante();
  }

  /** Traduit la phrase dans la langue d'écoute puis synthétise la voix (par morceaux si elle est longue). */
  private async preparerPhrase(texte: string, nom: string, langueVoix: string): Promise<PhrasePreparee | null> {
    try {
      const traduit = await firstValueFrom(this.translationService.translate(texte, langueVoix));
      if (!this.lectureVocaleActive() || this.langueEcoute() !== langueVoix) return null;
      // Texte inchangé : déjà dans la langue d'écoute (ou traduction indisponible), rien à lire.
      if (!traduit.trim() || traduit.trim() === texte) {
        this.etatVoix.set(`Phrase de ${nom} déjà dans votre langue d'écoute (ou traduction indisponible) : non lue.`);
        return null;
      }
      this.etatVoix.set('Synthèse de la voix…');
      const segments = await Promise.all(decouperPourVoix(traduit).map(async morceau => ({
        texte: morceau,
        url: await firstValueFrom(this.ttsService.synthesize(morceau, langueVoix)).catch(err => {
          this.signalerEchecVoix(err?.status);
          return null;
        })
      })));
      return { codeLangue: langueVoix, segments };
    } catch {
      return null;
    }
  }

  private async lireSuivante(): Promise<void> {
    if (this.lectureEnCours) return;
    const entree = this.fileLecture.shift();
    if (!entree) return;
    this.lectureEnCours = true;
    const generation = this.generationLecture;
    try {
      const phrase = await entree.prete;
      if (phrase) {
        for (const segment of phrase.segments) {
          if (generation !== this.generationLecture) return; // lecture arrêtée ou langue changée
          await this.jouerSegment(segment, phrase.codeLangue);
        }
      }
    } catch { /* on passe à la phrase suivante */ }
    if (generation !== this.generationLecture) return;
    this.lectureEnCours = false;
    this.lireSuivante();
  }

  /** Joue un morceau (voix Google, sinon voix du navigateur) ; se termine toujours, même en cas d'échec. */
  private jouerSegment(segment: { texte: string; url: string | null }, codeLangue: string): Promise<void> {
    return new Promise<void>(resolve => {
      let fini = false;
      const finir = () => { if (fini) return; fini = true; clearTimeout(garde); resolve(); };
      const garde = setTimeout(finir, DELAI_MAX_LECTURE_MS);
      const voixNavigateur = () => this.lireAvecVoixNavigateur({ texte: segment.texte, codeLangue }, finir);

      if (!segment.url) {
        // Google indisponible (clé absente, quota, réseau) : voix intégrée au navigateur.
        this.etatVoix.set('Voix Google indisponible : voix du navigateur');
        voixNavigateur();
        return;
      }
      let basculee = false;
      const basculer = () => { if (!basculee) { basculee = true; voixNavigateur(); } };
      this.lecteur.src = segment.url;
      this.lecteur.onended = finir;
      this.lecteur.onerror = basculer;
      this.etatVoix.set('Lecture (voix Google)');
      this.lecteur.play().catch(err => {
        if (err?.name === 'NotAllowedError') this.signalerEchecVoix('son-bloque');
        basculer();
      });
    });
  }

  /** Rend l'échec visible (sinon la voix est simplement muette) et rappelle la cause probable. */
  private signalerEchecVoix(statut: number | string | undefined): void {
    console.warn('[Écoute traduite] échec de la voix, statut :', statut);
    this.etatVoix.set('Échec de la voix (code ' + (statut ?? 'réseau') + ')');
    if (this.echecVoixSignale) return;
    this.echecVoixSignale = true;
    const detail = statut === 503 ? 'La clé Google Text-to-Speech est absente sur le serveur (GOOGLE_TTS_API_KEY).'
      : statut === 502 ? 'Google a refusé la synthèse vocale (clé, API Text-to-Speech ou facturation).'
      : statut === 401 || statut === 403 ? 'Session expirée : reconnectez-vous.'
      : statut === 'son-bloque' ? 'Le navigateur bloque le son : cliquez de nouveau sur « Écoute traduite ».'
      : 'Le service de voix ne répond pas (code ' + (statut ?? 'réseau') + ').';
    this.messageService.add({ severity: 'warn', summary: 'Écoute traduite', detail, life: 8000 });
  }

  private lireAvecVoixNavigateur(phrase: { texte: string; codeLangue: string }, finie: () => void): void {
    if (typeof speechSynthesis === 'undefined') { finie(); return; }
    const bcp47 = LANGUES_APPEL.find(l => l.code === phrase.codeLangue)?.bcp47 ?? 'fr-FR';
    const u = new SpeechSynthesisUtterance(phrase.texte);
    u.lang = bcp47;
    const voix = speechSynthesis.getVoices().find(v => v.lang.replace('_', '-').toLowerCase().startsWith(phrase.codeLangue));
    if (voix) u.voice = voix;
    u.onend = u.onerror = finie;
    speechSynthesis.speak(u);
  }

  private arreterLecture(): void {
    this.generationLecture++;
    this.fileLecture = [];
    this.lectureEnCours = false;
    this.lecteur.onended = null;
    this.lecteur.onerror = null;
    this.lecteur.pause();
    if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel();
  }

  private afficherSousTitre(sousTitre: SousTitre, estFinal: boolean): void {
    this.sousTitres.update(liste => {
      const autres = liste.filter(s => s.id !== sousTitre.id);
      return [...autres, sousTitre].slice(-MAX_SOUS_TITRES);
    });

    clearTimeout(this.sousTitresTimers.get(sousTitre.id));
    if (estFinal) {
      this.sousTitresTimers.set(sousTitre.id, setTimeout(() => {
        this.sousTitresTimers.delete(sousTitre.id);
        this.sousTitres.update(liste => liste.filter(s => s.id !== sousTitre.id));
      }, DUREE_AFFICHAGE_SOUS_TITRE_MS));
    }
  }

  private viderSousTitres(): void {
    this.sousTitresTimers.forEach(t => clearTimeout(t));
    this.sousTitresTimers.clear();
    this.dernierePartielle.clear();
    this.versionsSousTitres.clear();
    this.sousTitres.set([]);
  }

  isMobileDevice(): boolean {
    return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)
      || window.matchMedia('(max-width: 768px)').matches;
  }

  /** Détection par capacité réelle plutôt que par UA : certains Android récents
   * supportent le partage d'écran (au moins l'onglet/appli en cours) alors
   * qu'iOS Safari ne l'implémente pas du tout — un simple isMobileDevice()
   * masquait le bouton pour tout le monde, y compris les téléphones qui le supportent. */
  isScreenShareSupported(): boolean {
    return !!(navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function');
  }

  getCallLink(): string {
    // Lien vers l'application (et non vers Jitsi) : chaque invité retrouve ainsi ses propres
    // réglages de langue (je parle / j'écoute en / sous-titres en).
    return this.roomName ? `${window.location.origin}/rejoindre/${encodeURIComponent(this.roomName)}` : '';
  }

  copierLien(): void {
    const lien = this.getCallLink();
    if (!lien) return;
    navigator.clipboard.writeText(lien).then(() => {
      this.lienCopie.set(true);
      this.messageService.add({ severity: 'success', summary: 'Copié', detail: 'Lien de l\'appel copié !' });
      setTimeout(() => this.lienCopie.set(false), 2000);
    });
  }

  toggleInvitePanel(): void {
    this.showInvitePanel.update(v => !v);
  }

  envoyerInvitation(): void {
    const email = this.inviteEmail.trim();
    if (!email || !this.onInviteFn) return;

    const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailPattern.test(email)) {
      this.messageService.add({ severity: 'error', summary: 'Email invalide', detail: 'Veuillez saisir une adresse email valide' });
      return;
    }

    this.isInviting.set(true);
    this.onInviteFn(email).subscribe({
      next: () => {
        this.isInviting.set(false);
        this.messageService.add({ severity: 'success', summary: 'Invitation envoyée', detail: `Un lien de connexion a été envoyé à ${email}` });
        this.inviteEmail = '';
        this.showInvitePanel.set(false);
      },
      error: (err) => {
        this.isInviting.set(false);
        this.messageService.add({ severity: 'error', summary: 'Erreur', detail: err.error?.message || 'Impossible d\'envoyer l\'invitation' });
      }
    });
  }

  private chargerJitsiScript(): void {
    if (typeof JitsiMeetExternalAPI !== 'undefined') { this.jitsiLoaded = true; return; }
    const script = document.createElement('script');
    script.src = `https://${environment.jitsiDomain}/external_api.js`;
    script.onload = () => { this.jitsiLoaded = true; };
    script.onerror = () => {
      script.remove();
      this.jitsiScriptLoadAttempts++;
      if (this.jitsiScriptLoadAttempts <= 5) {
        setTimeout(() => this.chargerJitsiScript(), 2000);
      } else {
        this.messageService.add({ severity: 'error', summary: 'Erreur', detail: 'Impossible de charger Jitsi Meet' });
      }
    };
    document.head.appendChild(script);
  }
}
