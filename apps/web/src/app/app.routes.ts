import { inject } from '@angular/core';
import { environment } from '../environments/environment';
import { Router, Routes } from '@angular/router';
import { authGuard, guestGuard } from './guards/auth.guard';
import { unsavedChangesGuard } from './guards/unsaved-changes.guard';

export const routes: Routes = [
  {
    path: 'cli-login',
    loadComponent: () =>
      import('./pages/cli-login/cli-login.component').then((module) => module.CliLoginComponent),
  },
  {
    path: '',
    pathMatch: 'full',
    redirectTo: 'welcome',
  },
  {
    path: 'welcome',
    loadComponent: () =>
      import('./pages/welcome/welcome.component').then((module) => module.WelcomeComponent),
    canActivate: [guestGuard],
  },
  {
    path: 'login',
    loadComponent: () =>
      import('./pages/login/login.component').then((module) => module.LoginComponent),
    canActivate: [guestGuard],
  },
  {
    path: 'register',
    canMatch: [() => environment.registrationOpen || inject(Router).parseUrl('/login')],
    loadComponent: () =>
      import('./pages/register/register.component').then((module) => module.RegisterComponent),
    canActivate: [guestGuard],
  },
  {
    path: 'decks/new',
    loadComponent: () =>
      import('./pages/deck-create/deck-create.component').then(
        (module) => module.DeckCreateComponent,
      ),
    canActivate: [authGuard],
  },
  {
    path: 'home',
    loadComponent: () =>
      import('./pages/home/home.component').then((module) => module.HomeComponent),
    canActivate: [authGuard],
  },
  {
    path: 'speaking/history',
    loadComponent: () =>
      import('./pages/speaking-history/speaking-history.component').then(
        (module) => module.SpeakingHistoryComponent,
      ),
    canActivate: [authGuard],
  },
  {
    path: 'topic-conversations/history',
    loadComponent: () =>
      import('./pages/topic-conversation-history/topic-conversation-history.component').then(
        (module) => module.TopicConversationHistoryComponent,
      ),
    canActivate: [authGuard],
  },
  {
    path: 'topic-conversations',
    loadComponent: () =>
      import('./pages/topic-conversation/topic-conversation.component').then(
        (module) => module.TopicConversationComponent,
      ),
    canActivate: [authGuard],
  },
  {
    path: 'collections/new',
    loadComponent: () =>
      import('./pages/collection-pack-new/collection-pack-new.component').then(
        (module) => module.CollectionPackNewComponent,
      ),
    canActivate: [authGuard],
  },
  {
    path: 'collections/:id/edit',
    loadComponent: () =>
      import('./pages/collection-pack-edit/collection-pack-edit.component').then(
        (module) => module.CollectionPackEditComponent,
      ),
    canActivate: [authGuard],
  },
  {
    path: 'collections',
    loadComponent: () =>
      import('./pages/collection-pack-list/collection-pack-list.component').then(
        (module) => module.CollectionPackListComponent,
      ),
    canActivate: [authGuard],
  },
  {
    path: 'speaking',
    loadComponent: () =>
      import('./pages/speaking/speaking.component').then((module) => module.SpeakingComponent),
    canActivate: [authGuard],
  },
  {
    path: 'target-vocabulary/import',
    loadComponent: () =>
      import('./pages/target-vocabulary-import/target-vocabulary-import.component').then(
        (module) => module.TargetVocabularyImportComponent,
      ),
    canActivate: [authGuard],
  },
  {
    path: 'target-vocabulary',
    loadComponent: () =>
      import('./pages/target-vocabulary/target-vocabulary.component').then(
        (module) => module.TargetVocabularyComponent,
      ),
    canActivate: [authGuard],
  },
  {
    path: 'decks/:id/settings',
    loadComponent: () =>
      import('./pages/deck-settings/deck-settings.component').then(
        (module) => module.DeckSettingsComponent,
      ),
    canActivate: [authGuard],
    canDeactivate: [unsavedChangesGuard],
  },
  {
    path: 'decks/:id',
    loadComponent: () =>
      import('./pages/deck-detail/deck-detail.component').then(
        (module) => module.DeckDetailComponent,
      ),
    canActivate: [authGuard],
  },
  {
    path: 'decks',
    loadComponent: () =>
      import('./pages/deck-list/deck-list.component').then((module) => module.DeckListComponent),
    canActivate: [authGuard],
  },
  {
    path: 'decks/:deckId/cards/import',
    loadComponent: () =>
      import('./pages/card-import/card-import.component').then(
        (module) => module.CardImportComponent,
      ),
    canActivate: [authGuard],
  },
  {
    path: 'decks/:deckId/cards/new',
    loadComponent: () =>
      import('./pages/card-editor/card-editor.component').then(
        (module) => module.CardEditorComponent,
      ),
    canActivate: [authGuard],
  },
  {
    path: 'decks/:deckId/cards/:cardId/edit',
    loadComponent: () =>
      import('./pages/card-editor/card-editor.component').then(
        (module) => module.CardEditorComponent,
      ),
    canActivate: [authGuard],
  },
  {
    path: 'decks/:deckId/study',
    loadComponent: () =>
      import('./pages/study/study.component').then((module) => module.StudyComponent),
    canActivate: [authGuard],
  },
  {
    path: 'settings/vocab',
    loadComponent: () =>
      import('./pages/settings/vocab/settings-vocab.component').then(
        (module) => module.SettingsVocabComponent,
      ),
    canActivate: [authGuard],
  },
  {
    path: 'settings/speaking',
    loadComponent: () =>
      import('./pages/settings/speaking/settings-speaking.component').then(
        (module) => module.SettingsSpeakingComponent,
      ),
    canActivate: [authGuard],
    canDeactivate: [unsavedChangesGuard],
  },
  {
    path: 'settings',
    loadComponent: () =>
      import('./pages/settings/settings.component').then((module) => module.SettingsComponent),
    canActivate: [authGuard],
  },
  {
    path: '**',
    redirectTo: 'welcome',
  },
];
