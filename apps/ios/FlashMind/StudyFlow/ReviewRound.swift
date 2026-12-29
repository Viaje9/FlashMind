import SwiftUI

// 卡片、評分與重練共用同一份狀態。音訊、AI 及評分送出由上層提供。
struct ReviewRound<Sound: View, Extra: View>: View {
    let card: StudyCard
    @Binding var queue: ReviewQueue
    let generating: Bool
    let audioWarning: String?
    let submit: (Rating) -> Void
    @ViewBuilder var sound: (String, Bool) -> Sound
    @ViewBuilder var extra: () -> Extra
    #if os(iOS) || os(macOS)
    @GestureState private var swipe: Rating? = nil
    #endif

    var body: some View {
        VStack(spacing: 12) {
            HStack {
                ProgressView(value: Double(min(queue.completed, queue.cards.count)), total: Double(queue.cards.count))
                if queue.retrying { Text("重練 · 剩 \(queue.retryCount) 張").font(.caption.bold()) }
                else { Text("\(queue.completed + 1) / \(queue.cards.count)").font(.caption.monospacedDigit()) }
            }.padding(.horizontal, 20)
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    HStack {
                        Label(card.isNew ? "新卡" : "複習", systemImage: card.isNew ? "sparkles" : "arrow.clockwise")
                            .foregroundStyle(Color.ocean)
                        Spacer()
                        Text(card.direction.title).foregroundStyle(.secondary)
                    }.font(.subheadline.bold())
                    VStack(spacing: 14) {
                        Text(card.question)
                            .font(.system(.largeTitle, design: .rounded, weight: .bold))
                            .multilineTextAlignment(.center).selectableForStudy()
                        if card.direction == .forward { sound(card.front, true) }
                        if queue.revealed {
                            Divider().padding(.vertical, 6)
                            Text(card.answer).font(.title2.bold()).multilineTextAlignment(.center)
                                .foregroundStyle(Color.ocean).selectableForStudy()
                            if card.direction == .reverse { sound(card.front, true) }
                        }
                    }
                    .frame(maxWidth: .infinity, minHeight: 190)
                    .contentShape(Rectangle())
                    .onTapGesture { if !queue.revealed { queue.reveal() } }
                    #if os(iOS) || os(macOS)
                    .simultaneousGesture(DragGesture(minimumDistance: 25).onEnded { gesture in
                        guard queue.revealed, !generating,
                              let rating = Rating.swipe(x: gesture.translation.width, y: gesture.translation.height,
                                                        inScrollView: true) else { return }
                        submit(rating)
                    })
                    #endif
                    if queue.revealed {
                        examples
                        extra()
                    }
                    if let audioWarning { Text(audioWarning).font(.caption).foregroundStyle(.secondary) }
                }
                .padding(22).background(Color.panel, in: RoundedRectangle(cornerRadius: 26))
                .padding(.horizontal)
            }
            .id(card.key + String(queue.completed))
            if queue.revealed {
                #if os(iOS) || os(macOS)
                swipeBar
                #endif
                HStack(spacing: 10) {
                    ForEach(Rating.allCases, id: \.self) { rating in
                        Button {
                            submit(rating)
                        } label: {
                            VStack(spacing: 5) {
                                if queue.pending?.rating == rating { ProgressView() }
                                else { rating.symbol.font(.title3).foregroundStyle(rating.color) }
                                Text(rating.title).font(.subheadline.bold()).foregroundStyle(.primary)
                            }
                            .frame(maxWidth: .infinity, minHeight: 68)
                            .background(rating.color.opacity(0.13), in: RoundedRectangle(cornerRadius: 16))
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("study-rate-" + rating.rawValue)
                    }
                }
                .disabled(queue.pending != nil || generating)
                .padding(.horizontal)
            } else {
                Button("顯示答案") { queue.reveal() }
                    .buttonStyle(PrimaryAction()).padding(.horizontal)
                    .accessibilityIdentifier("study-reveal")
            }
        }
        .padding(.vertical, 12).frame(maxWidth: 620)
    }

    #if os(iOS) || os(macOS)
    // 只讓固定的評分區接受上滑，避免捲動長例句時誤送評分。
    private var swipeBar: some View {
        Text(swipe.map { "放開評為「" + $0.title + "」" } ?? "在此滑動　← 不知道　↑ 不熟悉　→ 知道")
            .font(.caption.weight(.medium))
            .foregroundStyle(swipe?.color ?? .secondary)
            .frame(maxWidth: .infinity, minHeight: 44)
            .background((swipe?.color ?? .secondary).opacity(0.08), in: Capsule())
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 20, coordinateSpace: .global)
                .updating($swipe) { value, state, _ in
                    state = Rating.swipe(x: value.translation.width, y: value.translation.height)
                }
                .onEnded { value in
                    guard let rating = Rating.swipe(x: value.translation.width, y: value.translation.height) else { return }
                    submit(rating)
                })
            .disabled(queue.pending != nil || generating)
            .accessibilityHidden(true)
            .padding(.horizontal)
    }
    #endif

    @ViewBuilder private var examples: some View {
        ForEach(card.meanings.indices, id: \.self) { index in
            let meaning = card.meanings[index]
            if let example = meaning.enExample?.nonempty {
                Divider()
                if card.meanings.count > 1 {
                    Text(meaning.zhMeaning).font(.caption.bold()).foregroundStyle(.secondary)
                }
                StudyExample(sentence: example, translation: meaning.zhExample) {
                    sound(example, false)
                }
            }
        }
        if let note = card.note?.nonempty {
            Label(note, systemImage: "note.text").font(.callout).foregroundStyle(.secondary)
        }
    }
}

struct StudyExample<Sound: View>: View {
    let sentence: String
    let translation: String?
    @ViewBuilder var sound: () -> Sound

    var body: some View {
        HStack(alignment: .top) {
            VStack(alignment: .leading, spacing: 6) {
                Text(sentence).selectableForStudy()
                if let translation = translation?.nonempty { Text(translation).font(.subheadline).foregroundStyle(.secondary) }
            }
            Spacer()
            sound()
        }
    }
}

struct RoundSummary: View {
    let queue: ReviewQueue
    let next: () -> Void
    let close: () -> Void

    var body: some View {
        ScrollView {
            VStack(spacing: 22) {
                StudySymbol(name: "checkmark.seal.fill", fallback: "✓")
                    .font(.system(size: 64)).foregroundStyle(.green)
                Text(queue.completed == 0 ? "目前沒有待學卡片" : "完成這一輪！").font(.title.bold())
                if queue.completed > 0 {
                    ForEach(Rating.allCases, id: \.self) { rating in
                        HStack {
                            Label(rating.title, systemImage: rating.icon)
                            Spacer()
                            Text("\(queue.count(rating)) 張").monospacedDigit()
                        }
                    }
                    Button("查看下一輪", action: next).buttonStyle(.bordered)
                } else {
                    Text("卡片的下次複習時間與每日上限由 FlashMind 安排。")
                        .foregroundStyle(.secondary).multilineTextAlignment(.center)
                }
                Button("返回牌組", action: close).buttonStyle(PrimaryAction())
            }.padding(32).frame(maxWidth: 500).frame(maxWidth: .infinity)
        }
    }
}

private extension Rating {
    var symbol: some View {
        StudySymbol(name: icon, fallback: self == .known ? "✓" : self == .unfamiliar ? "?" : "↻")
    }

    var icon: String {
        switch self {
        case .known: return "checkmark.circle.fill"
        case .unfamiliar: return "questionmark.circle.fill"
        case .unknown: return "arrow.counterclockwise.circle.fill"
        }
    }
    var color: Color {
        switch self {
        case .known: return .green
        case .unfamiliar: return .orange
        case .unknown: return .red
        }
    }
}

private extension View {
    @ViewBuilder func selectableForStudy() -> some View {
        #if os(iOS)
        textSelection(.enabled)
        #else
        self
        #endif
    }
}

#if !FLASHMIND_APP
private extension String {
    var nonempty: String? { isEmpty ? nil : self }
}
#endif
