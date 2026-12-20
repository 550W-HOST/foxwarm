using AppKit;
using Foundation;
using UserNotifications;
using WebKit;

namespace Foxwarm.Desktop;

/// <summary>One notification center delegate for the app. A show reply belongs to the exact
/// document that created it, including when the WebUI lives in a Code iframe.</summary>
internal sealed class DesktopNotifications : UNUserNotificationCenterDelegate
{
    private const string Category = "FoxwarmSession";
    private readonly UNUserNotificationCenter center = UNUserNotificationCenter.Current;
    private readonly Dictionary<string, (NSWindow Window, Action<string> Reply, Task Submitted)> live = [];

    internal DesktopNotifications()
    {
        center.Delegate = this;
        var category = UNNotificationCategory.FromIdentifier(Category, [], [], UNNotificationCategoryOptions.CustomDismissAction);
        center.SetNotificationCategories(new NSSet<UNNotificationCategory>(category));
    }

    // A script message with reply returns a Promise in its originating frame. The show Promise
    // stays pending until click or dismissal. No page-supplied callback or URL is evaluated.
    internal async void Receive(NSWindow window, NSDictionary request, Action<string> reply)
    {
        var action = (request["action"] as NSString)?.ToString();
        if (request.Count == 1 && action is "permission" or "request")
        {
            try
            {
                if (action == "request")
                    await center.RequestAuthorizationAsync(UNAuthorizationOptions.Alert | UNAuthorizationOptions.Sound);
                var settings = await center.GetNotificationSettingsAsync();
                reply(settings.AuthorizationStatus switch
                {
                    UNAuthorizationStatus.NotDetermined => "default",
                    UNAuthorizationStatus.Authorized or UNAuthorizationStatus.Provisional => "granted",
                    _ => "denied",
                });
            }
            catch (NSErrorException)
            {
                reply("denied");
            }
            return;
        }
        if (request["id"] is not NSString key || !Guid.TryParseExact(key.ToString(), "N", out _))
        {
            reply("close");
            return;
        }
        var id = key.ToString();
        if (request.Count == 2 && live.TryGetValue(id, out var item) && item.Window == window)
        {
            if (action == "close")
                Finish(id);
            else if (action == "submitted")
            {
                // The original show reply stays available for the eventual click or dismissal.
                try
                {
                    await item.Submitted;
                    reply("show");
                }
                catch (NSErrorException)
                {
                    reply("error");
                }
                return;
            }
        }
        if (action != "show" || request.Count != 4 || request["title"] is not NSString title
            || request["body"] is not NSString body || live.ContainsKey(id))
        {
            reply("close");
            return;
        }
        var content = new UNMutableNotificationContent
        {
            Title = title.ToString(),
            Body = body.ToString(),
            CategoryIdentifier = Category,
            Sound = UNNotificationSound.Default,
        };
        try
        {
            var submitted = center.AddNotificationRequestAsync(UNNotificationRequest.FromIdentifier(id, content, null));
            live.Add(id, (window, reply, submitted));
            await submitted;
            // The WebUI can acknowledge an already visible Session immediately after show.
            if (!live.ContainsKey(id))
                Remove(id);
        }
        catch (NSErrorException)
        {
            if (live.Remove(id, out _))
                reply("error");
        }
    }

    public override void WillPresentNotification(
        UNUserNotificationCenter center,
        UNNotification notification,
        Action<UNNotificationPresentationOptions> completionHandler
    ) => completionHandler(UNNotificationPresentationOptions.Banner | UNNotificationPresentationOptions.List | UNNotificationPresentationOptions.Sound);

    public override void DidReceiveNotificationResponse(
        UNUserNotificationCenter center,
        UNNotificationResponse response,
        Action completionHandler
    )
    {
        var id = response.Notification.Request.Identifier;
        var clicked = response.IsDefaultAction;
        BeginInvokeOnMainThread(() => Finish(id, clicked));
        completionHandler();
    }

    internal void CloseAll(NSWindow? window = null)
    {
        foreach (var (id, item) in live.ToArray())
            if (window is null || item.Window == window)
                Finish(id);
    }

    private void Finish(string id, bool clicked = false)
    {
        if (!live.Remove(id, out var item))
            return;
        Remove(id);
        if (clicked)
        {
            item.Window.Deminiaturize(null);
            item.Window.MakeKeyAndOrderFront(null);
            NSApplication.SharedApplication.Activate();
        }
        item.Reply(clicked ? "click" : "close");
    }

    private void Remove(string id)
    {
        center.RemovePendingNotificationRequests([id]);
        center.RemoveDeliveredNotifications([id]);
    }

    internal static WKUserScript DocumentScript(Uri scope) => new(
        new NSString($$"""
        if ({{DesktopNavigation.ScopeCondition(scope, includeFrames: true)}}) {
          const send = message => window.webkit.messageHandlers.foxwarmNotifications.postMessage(message);
          let permission = 'default';
          async function check(action) {
            const next = await send({action}).catch(() => 'denied');
            if (next !== permission) {
              permission = next;
              window.dispatchEvent(new Event('foxwarm-notification-permission'));
            }
            return permission;
          }
          window.Notification = class Notification extends EventTarget {
            static get permission() { return permission; }
            static requestPermission() { return check('request'); }
            #id = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
            #closed = false;
            constructor(title, options = {}) {
              super();
              this.title = String(title);
              this.body = String(options.body ?? '');
              for (const name of ['show', 'click', 'close', 'error']) {
                this.addEventListener(name, event => this['on' + name]?.(event));
              }
              if (permission !== 'granted') {
                this.#closed = true;
                queueMicrotask(() => this.dispatchEvent(new Event('error')));
                return;
              }
              send({action: 'show', id: this.#id, title: this.title, body: this.body})
                .catch(() => 'error').then(result => {
                  if (result === 'click' && !this.#closed) this.dispatchEvent(new Event('click'));
                  this.#closed = true;
                  this.dispatchEvent(new Event(result === 'error' ? 'error' : 'close'));
                });
              send({action: 'submitted', id: this.#id}).then(result => {
                if (result === 'show' && !this.#closed) this.dispatchEvent(new Event('show'));
              }).catch(() => {});
            }
            close() {
              if (this.#closed) return;
              this.#closed = true;
              send({action: 'close', id: this.#id}).catch(() => {});
            }
          };
          const refresh = () => check('permission');
          window.addEventListener('focus', refresh);
          window.addEventListener('pageshow', refresh);
          document.addEventListener('visibilitychange', refresh);
          refresh();
        }
        """),
        WKUserScriptInjectionTime.AtDocumentStart,
        false
    );
}
