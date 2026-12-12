Pod::Spec.new do |s|
  s.name           = 'SelectionMenu'
  s.version        = '0.1.0'
  s.summary        = 'Adds Comment to the iOS text selection menu of a web view'
  s.description    = 'A container view that adds Comment to its web view selection menu through UIResponder.buildMenu(with:)'
  s.license        = 'AGPL-3.0-only'
  s.author         = 'Zeke'
  s.homepage       = 'https://zeke.so'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }

  s.source_files = "**/*.{h,m,swift}"
end
