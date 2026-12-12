//
//  SceneDelegate.swift
//
//  Why this exists: apps linked against the iOS 27 SDK (Xcode 27) must
//  adopt the UIScene lifecycle, or UIKit traps at launch on iOS 27
//  (crash in _UIApplicationEvaluateRuntimeIssueForNoSceneLifecycleAdoption,
//  reproduced on the iOS 27 simulator, 2026-12-01). Capacitor 7's template
//  is AppDelegate-only, so this adds the single-window scene Pharos needs.
//
//  The window and MainViewController still come from Main.storyboard
//  (Info.plist UIApplicationSceneManifest > UISceneStoryboardFile), so the
//  bridge and plugin registration are unchanged.
//
//  Under a scene lifecycle UIKit stops calling the AppDelegate's
//  open-URL / continue-userActivity methods and delivers them here
//  instead. Both paths share AppDelegate.handleOpen / handleActivity so
//  the Meta glasses registration callback (pharos:// scheme or the
//  https://pharos-nl.fly.dev/glasses universal link) and Capacitor's App
//  plugin keep working, including when the link cold-launches the app.
//

import UIKit

class SceneDelegate: UIResponder, UIWindowSceneDelegate {

    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession,
               options connectionOptions: UIScene.ConnectionOptions) {
        // Cold launch via a link: the URL arrives here, not in openURLContexts.
        for ctx in connectionOptions.urlContexts {
            AppDelegate.handleOpen(ctx.url, options: Self.openOptions(ctx))
        }
        for activity in connectionOptions.userActivities {
            AppDelegate.handleActivity(activity)
        }
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        for ctx in URLContexts {
            AppDelegate.handleOpen(ctx.url, options: Self.openOptions(ctx))
        }
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        AppDelegate.handleActivity(userActivity)
    }

    private static func openOptions(_ ctx: UIOpenURLContext)
        -> [UIApplication.OpenURLOptionsKey: Any] {
        var opts: [UIApplication.OpenURLOptionsKey: Any] = [
            .openInPlace: ctx.options.openInPlace,
        ]
        if let src = ctx.options.sourceApplication {
            opts[.sourceApplication] = src
        }
        if let ann = ctx.options.annotation {
            opts[.annotation] = ann
        }
        return opts
    }
}
