import SwiftUI

struct StudyView: View {
    let deck: Deck
    @EnvironmentObject private var workspace: Workspace
    @Environment(\.dismiss) private var dismiss
    @AppStorage("autoPronounce") private var autoPronounce = false
    @State private var queue = ReviewQueue(cards: [])
    @State private var loading = true
    @State private var failure: String?
    @State private var message: String?
    @State private var related: RelatedExample?
    @State private var generating = false
    @State private var audioWarning: String?
    @State private var editing = false
    @State private var previous = false
    @State private var asking = false

    var body: some View {
        NavigationStack {
            Group {
                if loading { ProgressView("正在取得今日卡片…") }
                else if let failure {
                    Notice(message: failure) { Task { await load() } }.padding()
                } else if let card = queue.current {
                    practice(card)
                } else { finish }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Color.surface)
            .navigationTitle(deck.name).navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("結束") { dismiss() }.disabled(queue.pending != nil)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button { previous = true } label: {
                        Label("回看上一張", systemImage: "clock.arrow.circlepath")
                    }.disabled(queue.previous == nil || queue.pending != nil || loading)
                }
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        autoPronounce.toggle()
                    } label: {
                        Image(systemName: autoPronounce ? "speaker.wave.2.fill" : "speaker.slash")
                    }.accessibilityLabel(autoPronounce ? "關閉自動發音" : "開啟自動發音")
                }
            }
            .interactiveDismissDisabled(queue.pending != nil)
            .failed($message)
            .task { if loading { await load() } }
            .onDisappear { workspace.audio.stop() }
            .sheet(isPresented: $previous) {
                if let card = queue.previous {
                    NavigationStack {
                        List {
                            Text(card.question).font(.title.bold())
                            Text(card.answer).font(.title2)
                            ForEach(card.meanings) { meaning in
                                if let sentence = meaning.enExample?.nonempty {
                                    ExampleView(sentence: sentence, translation: meaning.zhExample)
                                }
                            }
                            Text("僅供回看，已儲存的評分不會變更。").font(.footnote).foregroundStyle(.secondary)
                        }
                        .navigationTitle("上一張卡片")
                        .toolbar { Button("完成") { previous = false } }
                    }
                }
            }
            .sheet(isPresented: $asking) {
                if let card = queue.current {
                    AssistantView(context: "這張卡片的單字和釋義是 " + card.front + " " + card.meanings.map(\.zhMeaning).joined(separator: "；"))
                }
            }
            .sheet(isPresented: $editing) {
                if let id = queue.current?.id {
                    CardEditor(deckID: deck.id, cardID: id, canDelete: false) {
                        Task { await refreshEditedCard(id) }
                    }
                }
            }
        }
    }

    private func practice(_ card: StudyCard) -> some View {
        ReviewRound(card: card, queue: $queue, generating: generating,
                    audioWarning: audioWarning, submit: submit) { text, isWord in
            Pronunciation(text: text, word: isWord)
        } extra: {
            answerActions(card)
        }
        .task(id: "\(card.key)-\(queue.revealed)-\(autoPronounce)") {
            guard autoPronounce, (card.direction == .reverse) == queue.revealed else { return }
            do { try await workspace.audio.speak(card.front, word: true, api: workspace.api) }
            catch { if !Task.isCancelled { audioWarning = error.displayMessage } }
        }
    }

    private var finish: some View {
        RoundSummary(queue: queue, next: { Task { await load() } }, close: { dismiss() })
    }

    @ViewBuilder
    private func answerActions(_ card: StudyCard) -> some View {
        if let related {
            Divider()
            Text("關聯例句").font(.caption.bold()).foregroundStyle(Color.ocean)
            ExampleView(sentence: related.enExample, translation: related.zhExample)
            Button("將這個例句加入卡片", systemImage: "plus.circle") {
                Task { await saveExample(related, for: card) }
            }.disabled(generating || queue.pending != nil)
            if !related.unfamiliarWords.isEmpty {
                Text("延伸單字  " + related.unfamiliarWords.joined(separator: "、")).font(.footnote)
            }
        }
        HStack {
            Button { Task { await generate(card) } } label: {
                if generating { ProgressView() } else { Label("關聯例句", systemImage: "sparkles") }
            }
            Spacer()
            Button { asking = true } label: { Label("提問", systemImage: "bubble.left") }
            Spacer()
            Button {
                editing = true
            } label: { Label("編輯", systemImage: "pencil") }
        }.font(.subheadline).disabled(queue.pending != nil || generating)
    }

    private func load() async {
        loading = true
        defer { loading = false }
        failure = nil
        related = nil
        audioWarning = nil
        do {
            let cards = try await workspace.api.studyCards(in: deck.id)
            queue = ReviewQueue(cards: cards)
        } catch { failure = error.displayMessage }
    }

    private func submit(_ rating: Rating) {
        guard !generating, !loading, failure == nil, let request = queue.begin(rating) else { return }
        workspace.audio.stop()
        Task {
            do {
                try await workspace.api.submitReview(request, in: deck.id)
                related = nil
                audioWarning = nil
                queue.confirm(request)
            } catch {
                queue.fail()
                // 此 API 沒有冪等鍵，連線中斷可能已完成評分，不直接重送。
                failure = error.displayMessage + " 請重新取得最新排程，再繼續複習。"
            }
        }
    }

    private func generate(_ card: StudyCard) async {
        guard !generating else { return }
        generating = true
        defer { generating = false }
        do {
            related = try await workspace.api.send("decks/\(deck.id)/study/cards/\(card.id)/related-example", EmptyBody())
        } catch { message = error.displayMessage }
    }

    private func saveExample(_ example: RelatedExample, for card: StudyCard) async {
        guard !generating, queue.pending == nil else { return }
        generating = true
        defer { generating = false }
        do {
            let path = "decks/\(deck.id)/cards/\(card.id)"
            // 先讀取最新釋義，避免重試或其他裝置編輯時覆蓋既有內容。
            var latest: CardDraft = try await workspace.api.get(path)
            let meaning = Meaning(zhMeaning: example.zhMeaning, enExample: example.enExample, zhExample: example.zhExample)
            if !latest.meanings.contains(meaning) {
                latest.meanings.append(meaning)
                latest = try await workspace.api.send(path, ["meanings": latest.meanings], method: "PATCH")
            }
            queue.update(id: card.id, using: latest)
            related = nil
        } catch { message = error.displayMessage }
    }

    private func refreshEditedCard(_ id: String) async {
        do {
            let draft: CardDraft = try await workspace.api.get("decks/\(deck.id)/cards/\(id)")
            queue.update(id: id, using: draft)
            related = nil
        } catch { message = error.displayMessage }
    }
}

struct ExampleView: View {
    let sentence: String
    let translation: String?
    var body: some View {
        StudyExample(sentence: sentence, translation: translation) {
            Pronunciation(text: sentence)
        }
    }
}
