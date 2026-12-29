import SwiftUI

@main
struct FlashMindApp: App {
    // XCTest 與 SwiftUI 預覽的宿主不讀取鑰匙圈或連線至正式站。
    @StateObject private var session = Session(
        restoreSession: ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil
            && ProcessInfo.processInfo.environment["XCODE_RUNNING_FOR_PREVIEWS"] != "1"
    )
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            Group {
                if session.checking {
                    ProgressView("正在確認登入狀態…")
                        .task { await session.restore() }
                } else if let workspace = session.workspace {
                    MainTabs()
                        .id(ObjectIdentifier(workspace))
                        .environmentObject(workspace)
                        .environmentObject(workspace.audio)
                        .task { await workspace.refresh() }
                        .onChange(of: phase) { _, phase in
                            if phase == .active { Task { await workspace.refresh() } }
                            if phase == .background { workspace.audio.stop() }
                        }
                } else {
                    LoginView()
                }
            }
            .environmentObject(session)
            .onChange(of: phase, initial: true) { _, state in session.appIsActive = state == .active }
            .tint(.ocean)
        }
    }
}

private struct MainTabs: View {
    var body: some View {
        TabView {
            NavigationStack { DecksView() }
                .tabItem { Label("今天", systemImage: "rectangle.stack.fill") }
            NavigationStack { VocabularyView() }
                .tabItem { Label("目標單字", systemImage: "scope") }
            NavigationStack { PracticeView() }
                .tabItem { Label("練習", systemImage: "waveform") }
            NavigationStack { CollectionsView() }
                .tabItem { Label("收藏包", systemImage: "bookmark.fill") }
        }
    }
}

private struct LoginView: View {
    @EnvironmentObject private var session: Session
    @State private var email = ""
    @State private var password = ""
    @State private var remember = true
    @FocusState private var focused: Field?
    private enum Field { case email, password }

    var body: some View {
        LoginPage {
            if let ticket = session.pairing {
                pairing(ticket)
            } else {
                fields
            }
            if let message = session.message {
                if session.canRetryRestore {
                    Notice(message: "無法恢復上次登入。" + message) { Task { await session.restore() } }
                        .disabled(session.busy)
                } else { Notice(message: message) }
            }
            if session.configured {
                Label(session.address.replacingOccurrences(of: "https://", with: ""), systemImage: "lock.fill")
                    .font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
            }
        }
        .scrollDismissesKeyboard(.interactively)
    }

    private var fields: some View {
        SignInForm(remember: $remember, busy: session.busy, ready: ready, submit: login) {
            if !session.configured {
                TextField("https://你的站台.workers.dev", text: $session.address)
                    .textContentType(.URL).keyboardType(.URL).textInputAutocapitalization(.never)
                    .autocorrectionDisabled().inputPanel().accessibilityLabel("信任的 FlashMind 站台")
                Text("請只輸入你信任的 FlashMind 站台。").font(.footnote).foregroundStyle(.secondary)
            }
            TextField("電子郵件", text: $email)
                .textContentType(.username).keyboardType(.emailAddress).autocorrectionDisabled()
                .textInputAutocapitalization(.never).focused($focused, equals: .email)
                .submitLabel(.next).onSubmit { focused = .password }
                .inputPanel().accessibilityIdentifier("login-email")
            SecureField("密碼", text: $password)
                .textContentType(.password).focused($focused, equals: .password)
                .submitLabel(.go).onSubmit { login() }.inputPanel().accessibilityIdentifier("login-password")
        } options: {
            Button {
                focused = nil
                Task { await session.startPairing(remember: remember) }
            } label: {
                Label("用網頁帳號配對（含 Google）", systemImage: "safari")
                    .font(.subheadline.bold()).frame(maxWidth: .infinity, minHeight: 44)
            }
            .disabled(session.address.nonempty == nil)
            Text("目前僅開放受邀帳號。").font(.footnote).foregroundStyle(.secondary)
        }
    }

    private var ready: Bool {
        email.trimmed.contains("@") && password.count >= 8 && session.address.nonempty != nil && !session.busy
    }

    private func login() {
        guard ready else { return }
        focused = nil
        Task { await session.signIn(email: email, password: password, remember: remember) }
    }

    private func pairing(_ ticket: Pairing) -> some View {
        VStack(alignment: .leading, spacing: 18) {
            Text("在 Safari 確認配對").font(.title2.bold())
            Text("先登入網頁，再開啟授權頁。網站會顯示「CLI 登入授權」。核對帳號後輸入下方代碼，允許此 App 使用帳號，然後回到 App。")
            Text(ticket.pairingCode).font(.title.monospaced().bold()).textSelection(.enabled)
            Text("代碼 5 分鐘內有效，請勿分享。網頁授權的有效期最長 30 天。").font(.footnote).foregroundStyle(.secondary)
            if let login = URL(string: session.address + "/login"), let verify = URL(string: ticket.verificationUrl) {
                Link("1. 登入 FlashMind 網頁", destination: login)
                Link("2. 開啟授權頁", destination: verify).buttonStyle(PrimaryAction())
            }
            HStack { ProgressView(); Text("等候確認中…"); Spacer(); Button("取消") { session.cancelPairing() } }
        }
    }
}

#if DEBUG
#Preview("登入與複習") {
    FlashMindPreview()
}
#endif
